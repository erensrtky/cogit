import { type ChatTurn, findSession } from "../agents/index.js";
import { currentBranch, distillAtClose } from "../captures.js";
import type { Io } from "../io.js";
import { hashTurns, upgradeSessionIds } from "../messages.js";
import { parseMessageRef } from "../schema/common.js";
import { BranchSummary, type Session, Status } from "../schema/session.js";
import { applyEvents, readEvents } from "../store/events.js";
import { loadConfig, loadSession } from "../store/stores.js";
import { actionLines, agentRecord, withoutNulls, writableAnswer } from "./backfill.js";
import { type CandidateSession, candidateSessions, sessionWrite } from "./session.js";

/**
 * The session-end pass (the "closing link"). One side-model call over the whole
 * session: it splits the session into threads and says what each grew from;
 * the parents follow from that in code, so the model never has to pick a parent
 * id per message (which it does poorly: it defaults to "the previous one"). The
 * same call writes the branch summaries (L1) and the one line on where the
 * session left off (L0).
 */

/** One thread as the model returns it. */
export interface Thread {
  name: string;
  /** Ranges of labels, e.g. "m7-m15, m19-m33": a thread can pause for a detour. */
  messages: string;
  /** The message the thread starts from; null for a brand-new start. */
  from?: string | null;
  asked?: string;
  outcome?: string;
  open?: string;
}

/** How much of a message and a reply the pass reads: the gist is enough to tell topics apart. */
const USER_LIMIT = 400;
const REPLY_LIMIT = 220;

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/** The labels a range list names, in the order given, limited to the known ones. */
export function threadMembers(spec: string, known: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const match of spec.matchAll(/m(\d+)(?:\s*[-–]\s*m?(\d+))?/g)) {
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    for (let n = from; n <= Math.min(to, from + 10_000); n += 1)
      if (known.has(`m${n}`)) out.push(`m${n}`);
  }
  return out;
}

/**
 * Parents from threads, by label, for every message after the first:
 * - the same thread as the previous message: the previous message;
 * - back to a thread seen before: that thread's latest message;
 * - the first message of a new thread: its `from` when that is an earlier
 *   message, a root when `from` is null, else the previous message.
 * A message no thread names keeps the previous message.
 */
export function deriveParents(order: string[], threads: Thread[]): Map<string, string | null> {
  const known = new Set(order);
  const threadOf = new Map<string, number>();
  threads.forEach((thread, index) => {
    for (const label of threadMembers(thread.messages, known))
      if (!threadOf.has(label)) threadOf.set(label, index);
  });
  const position = new Map(order.map((label, at) => [label, at]));
  const latest = new Map<number, string>();
  const parents = new Map<string, string | null>();
  order.forEach((label, at) => {
    const thread = threadOf.get(label);
    if (at > 0) {
      const previous = order[at - 1] as string;
      let parent: string | null = previous;
      if (thread !== undefined && thread !== threadOf.get(previous)) {
        const seen = latest.get(thread);
        if (seen !== undefined) parent = seen;
        else {
          const from = threads[thread]?.from;
          if (from === null) parent = null;
          else if (typeof from === "string") {
            const target = from.split(":").at(-1) ?? "";
            const targetAt = position.get(target);
            if (targetAt !== undefined && targetAt < at) parent = target;
          }
        }
      }
      parents.set(label, parent);
    }
    if (thread !== undefined) latest.set(thread, label);
  });
  return parents;
}

/** A branch summary within the schema's limits, or undefined when the model left it thin. */
function summaryOf(thread: Thread): BranchSummary | undefined {
  const parsed = BranchSummary.safeParse({
    title: clip(thread.name ?? "", 80),
    asked: clip(thread.asked ?? "", 300),
    outcome: clip(thread.outcome ?? "", 600),
    open: clip(thread.open ?? "", 300),
  });
  return parsed.success ? parsed.data : undefined;
}

function candidatePart(sessions: CandidateSession[]): string[] {
  if (sessions.length === 0) return [];
  const lines = sessions.map((s) => {
    const branches = s.branches
      .map(
        (b) =>
          `    · ${b.title}${b.open ? ` (open: ${clip(b.open, 120)})` : ""} → ${s.sessionId}:${b.last.id}`,
      )
      .join("\n");
    const last = s.messages.at(-1);
    return [
      `- ${s.sessionId} "${s.title}" (${s.updatedAt})${s.leftOff ? `: ${s.leftOff}` : ""}`,
      branches,
      last ? `    · last message: ${last.title} → ${s.sessionId}:${last.id}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });
  return [
    "Earlier sessions of this project, newest first, with where each left off and its threads:",
    ...lines,
    'If the first message continues one of them, set "continues" to the reference after → of the thread it picks up; otherwise null. Only when the first message clearly continues that work.',
    "",
  ];
}

/** The prompt of the session-end pass. */
export function closePrompt(
  turns: ChatTurn[],
  record: Session,
  opts: { language: string; candidates: CandidateSession[]; status: boolean },
): string {
  const writing = opts.language === "auto" ? "the conversation's language" : opts.language;
  const nodes = new Map(record.nodes.map((node) => [node.id, node]));
  const labelOf = new Map(turns.map((turn) => [turn.hash ?? turn.id, turn.label ?? turn.id]));
  let previousAt: string | undefined;
  const blocks = turns.map((turn) => {
    const node = nodes.get(turn.hash ?? turn.id);
    const gap =
      previousAt === undefined
        ? 0
        : Math.round((Date.parse(turn.at) - Date.parse(previousAt)) / 60_000);
    previousAt = turn.at;
    const parent = node?.parent ? (labelOf.get(node.parent) ?? node.parent) : "null";
    return [
      `### ${turn.label ?? turn.id} · ${turn.at}${gap >= 30 ? ` · gap ${gap} min` : ""} · current parent=${parent}`,
      ...(node ? [`title: ${node.title}`] : []),
      `USER: ${clip(turn.text, USER_LIMIT)}`,
      `AGENT: ${clip(turn.replies.join(" "), REPLY_LIMIT) || "(no written reply)"}`,
      ...actionLines(turn).map((line) => line.slice(0, 260)),
    ].join("\n");
  });
  const status = opts.status
    ? ', "status": {"goal": "one sentence", "done": ["an outcome"], "pending": [{"text": "one piece of open work, in the user\'s words", "needsUser": false}], "next": "a concrete step"}'
    : "";
  return [
    "You close a cogit lineage record at the end of a coding session. Each user message below is listed with what the agent did.",
    "Split the session into threads. A thread is one line of work with one goal: a feature, a bug, a release, a discussion, an idea.",
    "",
    "Rules:",
    '- Every message belongs to exactly one thread. List a thread\'s messages as ranges, e.g. "m7-m15, m19-m33": a thread can pause for a detour and resume later.',
    "- A detour is a thread the user opens in the middle of another one and then leaves (a side question, an idea, an unrelated check). When the user goes back to the earlier work, those messages belong to the earlier thread again.",
    "- Short approvals and follow-ups ('do it', 'yap hadi', 'commit at', 'ne durumdayız?') belong to the thread of the message before them.",
    "- Similar subject is not enough to join threads; the goal must be the same.",
    "- For each thread give `from`: the message whose outcome it starts from. Usually the message just before the thread's first message; for a detour the message it interrupts (the same); for a new task after a finished one, the last message of the finished thread; null only if the first message would work as the first message of a brand-new chat.",
    "",
    "Then write a branch summary for every thread (asked: what the user wanted; outcome: what it meant and what came of it; open: what is still open, or empty), and leftOff: one line saying where the session left off, so a later session can decide whether to continue it.",
    "Outcome, open and leftOff describe the state at the end: read each thread to its last message, and the whole session to its last messages. A problem or task a later message fixed, finished or dropped is done, not open; never report a mid-session state as where things stand.",
    ...(opts.status
      ? [
          "Write the status the way the user would say it. `goal`: one sentence. `done`: what the session finished, as outcomes. `pending`: the work it still leaves open, one item per ask in the user's words — never a checklist of commands; a release and the restart it needs are one item, and a step that serves nothing is dropped. Mark `needsUser` when only the user can decide or act (a choice, an approval, a credential). A session usually leaves none or a few.",
        ]
      : []),
    `Write text in ${writing}; JSON keys stay English. Never invent what is not in the record. Never write secrets, credentials or personal data.`,
    "",
    ...candidatePart(opts.candidates),
    `Return only one JSON object, no code fences: {"threads": [{"name": "a few words", "messages": "m1-m6, m55-m66", "from": null, "asked": "...", "outcome": "...", "open": ""}], "leftOff": "..."${
      opts.candidates.length > 0 ? ', "continues": null' : ""
    }${status}}`,
    "",
    ...blocks,
  ].join("\n");
}

/**
 * Turns the pass's answer into a `session write` payload: derived parents for
 * the messages whose parent changes, a branch summary on each thread's first
 * message, `leftOff`, and the first message's earlier-session parent. The side
 * write keeps every parent and note the main agent wrote.
 */
export function closePayload(
  answer: Record<string, unknown>,
  turns: ChatTurn[],
  record: Session,
  opts: { status: boolean },
): Record<string, unknown> {
  const nodes = new Map(record.nodes.map((node) => [node.id, node]));
  const recorded = turns.filter((turn) => nodes.has(turn.hash ?? turn.id));
  const order = recorded.map((turn) => turn.label ?? turn.id);
  const idOf = new Map(recorded.map((turn) => [turn.label ?? turn.id, turn.hash ?? turn.id]));
  const threads = (Array.isArray(answer.threads) ? answer.threads : []).filter(
    (t): t is Thread => typeof t === "object" && t !== null && typeof t.messages === "string",
  );
  const parents = threads.length > 0 ? deriveParents(order, threads) : new Map();
  const branches = new Map<string, BranchSummary>();
  const known = new Set(order);
  for (const thread of threads) {
    const first = threadMembers(thread.messages, known).sort(
      (a, b) => order.indexOf(a) - order.indexOf(b),
    )[0];
    const summary = summaryOf(thread);
    if (first !== undefined && summary && !branches.has(first)) branches.set(first, summary);
  }

  const out: Record<string, unknown>[] = [];
  order.forEach((label, at) => {
    const id = idOf.get(label) as string;
    const node = nodes.get(id);
    if (!node) return;
    const entry: Record<string, unknown> = { id: label, kind: "message", title: node.title };
    let changed = false;
    if (at === 0) {
      const continues = answer.continues;
      if (
        node.parent === null &&
        typeof continues === "string" &&
        parseMessageRef(continues).sessionId !== null
      ) {
        entry.parent = continues;
        changed = true;
      }
    } else if (parents.has(label)) {
      const parent = parents.get(label) as string | null;
      const parentId = parent === null ? null : (idOf.get(parent) ?? parent);
      if (parentId !== (node.parent ?? null)) {
        entry.parent = parent;
        changed = true;
      }
    }
    const branch = branches.get(label);
    if (branch) {
      entry.branch = branch;
      changed = true;
    }
    if (changed) out.push(entry);
  });

  const payload: Record<string, unknown> = { sessionId: record.sessionId, nodes: out };
  // The last pass over a session: one still without a title would show its bare
  // id everywhere, so it takes its first thread's title, else its first message's.
  if (record.title.trim() === "") {
    const first = order[0];
    const node = first === undefined ? undefined : nodes.get(idOf.get(first) as string);
    const fallback =
      (first === undefined ? undefined : branches.get(first)?.title) ??
      node?.branch?.title ??
      node?.title;
    if (fallback !== undefined && fallback.trim() !== "") payload.title = clip(fallback, 200);
  }
  if (typeof answer.leftOff === "string" && answer.leftOff.trim() !== "")
    payload.leftOff = clip(answer.leftOff, 400);
  // A malformed status would fail the whole write; it is left out instead.
  const status = opts.status ? Status.safeParse(answer.status) : undefined;
  if (status?.success) payload.status = status.data;
  return payload;
}

/**
 * `cogit backfill <session-id> --close`: runs the session-end pass over a
 * recorded session and writes its answer as the side model. Nothing recorded
 * yet means nothing to close.
 */
/** Whether the record's status says nothing yet (a short session the agent never recorded). */
export function statusIsEmpty(record: Session): boolean {
  const { goal, done, pending, next } = record.status;
  return goal === "" && done.length === 0 && pending.length === 0 && next === "";
}

/**
 * The prompt for the Quality review at the session end. The run resumes the
 * session itself, so the conversation, the agent's tool calls and their output
 * are already in its context; the prompt only carries the record to check.
 */
export function reviewPrompt(
  turns: ChatTurn[],
  record: Session,
  opts: { language: string; messageSummaries: boolean },
): string {
  const writing = opts.language === "auto" ? "the conversation's language" : opts.language;
  const nodes = new Map(record.nodes.map((node) => [node.id, node]));
  const listed = turns.flatMap((turn) => {
    const node = nodes.get(turn.hash ?? turn.id);
    if (!node) return [];
    const fields = {
      title: node.title,
      ...(node.summary ? { summary: node.summary } : {}),
      ...(node.decidedBy ? { decidedBy: node.decidedBy } : {}),
      ...(node.why ? { why: node.why } : {}),
      ...(node.alternatives?.length ? { alternatives: node.alternatives } : {}),
      ...(node.agentDecisions?.length ? { agentDecisions: node.agentDecisions } : {}),
      ...(node.work?.length ? { work: node.work } : {}),
      ...(node.commits?.length ? { commits: node.commits } : {}),
    };
    return [`- ${node.id} (${turn.label ?? turn.id}): ${JSON.stringify(fields)}`];
  });
  return [
    "This session has ended, and you are the agent that worked in it. cogit kept a record of it while you worked; most of it was written by a small model that read the chat from the outside and could not see what you noticed in the code. Check the record against what you actually did and decided, and return the corrections.",
    "",
    "For each message, fix or add:",
    '- agentDecisions ([{"title": "...", "why": "...", "alternatives": [{"option": "...", "why": "..."}]}]): the technical choices you made with a reason — an approach you took in the code, a pitfall you found, what you tried and dropped. alternatives only lists options someone actually named before the choice, each as an object.',
    "- work (short items), commits (short hashes in this repository) and files (a few paths), when they are missing or wrong.",
    "- The user's own decision (decidedBy, why, alternatives) only when it is wrong.",
    ...(opts.messageSummaries ? ["- summary, when it misses what came of the message."] : []),
    "Then write the status as it stands now that the session has ended: goal (one sentence), done (outcomes), pending ([{text, needsUser}], the work still open, in the user's words) and next.",
    "",
    'Rules: send only the messages you change, each with its id exactly as listed, kind "message" and its title; never send parent, links or branch; never make up an id. Record decisions and reasons, never secrets, credentials, personal data, file contents or command output. Write in ' +
      `${writing}; JSON keys stay in English.`,
    "",
    "The record:",
    ...listed,
    "",
    `Return only one JSON object, no commentary and no code fences: {"sessionId": ${JSON.stringify(
      record.sessionId,
    )}, "nodes": [...], "status": {...}}`,
  ].join("\n");
}

/** An option given as a bare string (a model's shortcut) becomes `{ option, why: "" }`. */
function optionObjects(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return list.map((item) => (typeof item === "string" ? { option: item, why: "" } : item));
}

function withOptionObjects(node: Record<string, unknown>): Record<string, unknown> {
  const out = { ...node };
  if (out.alternatives !== undefined) out.alternatives = optionObjects(out.alternatives);
  if (Array.isArray(out.agentDecisions))
    out.agentDecisions = out.agentDecisions.map((decision) =>
      typeof decision === "object" && decision !== null && "alternatives" in decision
        ? {
            ...(decision as Record<string, unknown>),
            alternatives: optionObjects((decision as Record<string, unknown>).alternatives),
          }
        : decision,
    );
  return out;
}

/**
 * Quality mode at the session end (story: close the short-session hole): the
 * session's own model resumes the conversation headless, without persisting
 * anything, and corrects the record as the agent that did the work. Its cache
 * is still warm, so this costs about one more message. Never on a retry from a
 * later session: by then the cache is cold, and the side model's pass is enough.
 */
async function reviewAtClose(root: string, sessionId: string, io: Io): Promise<void> {
  const found = await findSession(sessionId, io.env);
  const loaded = await loadSession(root, sessionId);
  if (!found || !loaded.found || !loaded.ok) return;
  const { agent, file } = found;
  const model = await agent.readSessionModel(file);
  if (model === undefined) {
    io.warn(`no model found in the transcript of ${sessionId}; skipping the Quality review`);
    return;
  }
  const turns = hashTurns(sessionId, await agent.readConversation(file));
  const upgraded = upgradeSessionIds(loaded.data, turns);
  const record: Session = {
    ...upgraded,
    nodes: applyEvents(upgraded.nodes, await readEvents(root, sessionId)),
  };
  const config = await loadConfig(io.env);
  const prompt = reviewPrompt(turns, record, {
    language: config.language,
    messageSummaries: config.messageSummaries,
  });
  const cwd = (await agent.readSessionCwd(file)) ?? root;
  const answer = withoutNulls(
    agentRecord(
      await agent.run(prompt, model, io.env, { sessionId, cwd }, { root, kind: "review" }),
    ),
  );
  // The review corrects notes; the structure stays the side model's and the close pass's.
  const nodes = Array.isArray(answer.nodes)
    ? answer.nodes.map((node) => {
        if (typeof node !== "object" || node === null) return node;
        const { parent: _p, links: _l, branch: _b, ...rest } = node as Record<string, unknown>;
        return withOptionObjects(rest);
      })
    : undefined;
  // A field the schema refuses is dropped on its own, never the whole review.
  const { payload, dropped } = writableAnswer(
    {
      ...(nodes === undefined ? {} : { nodes }),
      ...(answer.status === undefined ? {} : { status: answer.status }),
    },
    "agent",
  );
  if (dropped > 0) io.warn(`dropped ${dropped} malformed field(s) from the Quality review`);
  await sessionWrite({ dir: root }, io, async () => JSON.stringify({ ...payload, sessionId }));
}

export async function closeSession(
  root: string,
  sessionId: string,
  io: Io,
  opts: { review?: boolean } = {},
): Promise<void> {
  const reviewed =
    opts.review === true && (await loadConfig(io.env)).recorder === "mixed"
      ? await reviewAtClose(root, sessionId, io).then(
          () => true,
          (err: Error) => {
            io.warn(`the Quality review did not finish: ${err.message}`);
            return false;
          },
        )
      : false;
  if (reviewed) io.out(`reviewed ${sessionId} with the session's own model`);
  const found = await findSession(sessionId, io.env);
  const loaded = await loadSession(root, sessionId);
  if (!found || !loaded.found || !loaded.ok) {
    io.out(`session ${sessionId} has no record to close`);
    return;
  }
  const { agent, file } = found;
  const turns = hashTurns(sessionId, await agent.readConversation(file));
  const upgraded = upgradeSessionIds(loaded.data, turns);
  const record: Session = {
    ...upgraded,
    nodes: applyEvents(upgraded.nodes, await readEvents(root, sessionId)),
  };
  const recorded = new Set(record.nodes.map((node) => node.id));
  const closing = turns.filter((turn) => recorded.has(turn.hash ?? turn.id));
  if (closing.length === 0) {
    io.out(`session ${sessionId} has no recorded message to close`);
    return;
  }
  const config = await loadConfig(io.env);
  const firstNode = record.nodes.find((node) => node.id === (closing[0]?.hash ?? ""));
  // Only a first message that still hangs from nothing looks at earlier sessions.
  const candidates =
    firstNode && firstNode.parent === null ? await candidateSessions(root, sessionId, io.env) : [];
  // The status belongs to the main agent unless only the side model records.
  // A session that ended before the agent's first record pass (a short chat)
  // leaves it empty, so this pass fills it: without a status there are no
  // pending items in the record.
  const status = config.recorder === "side" || statusIsEmpty(record);
  const prompt = closePrompt(closing, record, {
    language: config.language,
    candidates,
    status,
  });
  const answer = agentRecord(
    await agent.run(prompt, config.sideModel, io.env, undefined, { root, kind: "side" }),
  );
  const payload = closePayload(answer, closing, record, { status });
  await sessionWrite({ dir: root, by: "side" }, io, async () => JSON.stringify(payload));
  // One more side call looks for lasting decisions and rules to propose. It
  // reads the record as just written, so it needs the close pass to have
  // landed; the branch is the one the session ran on, so the candidates are
  // offered only in that branch's pull request.
  const closed = await loadSession(root, sessionId);
  if (closed.found && closed.ok) {
    const cwd = (await agent.readSessionCwd(file)) ?? root;
    await distillAtClose(root, closed.data, io, { branch: await currentBranch(cwd, io.env) });
  }
}
