import { loadAdrs } from "./adr.js";
import { agentNamed } from "./agents/index.js";
import { agentRecord } from "./commands/backfill.js";
import { buildProject } from "./commands/build.js";
import { findGitRoot } from "./git.js";
import type { Io } from "./io.js";
import type { Session } from "./schema/session.js";
import {
  addCandidates,
  type CandidateDraft,
  type CaptureItem,
  readCaptures,
} from "./store/captures.js";
import { LockBusyError, withLock } from "./store/lock.js";
import { projectPaths } from "./store/paths.js";
import { loadConfig } from "./store/stores.js";
import {
  type CandidateInput,
  type CandidateSourceSession,
  candidateInput,
  hasDecisionWork,
} from "./view/captures.js";
import { buildMessages } from "./view/lineage.js";

/**
 * The decision-candidate pass: one headless side-model call over a session
 * that touched the code, proposing at most three lasting decisions it made.
 * The user accepts one (it becomes a `proposed` ADR) or dismisses it. The
 * pass never writes an ADR itself.
 *
 * It runs at session end from the close pass, behind a per-session lock, and
 * can be run by hand (`cogit captures distill`) for existing sessions.
 */

/** At most this many candidates per session: most sessions decide nothing lasting. */
export const DISTILL_LIMIT = 3;

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/** What the prompt must never propose again: titles of ADRs and of earlier candidates. */
export interface CandidateVeto {
  adrs: string[];
  dismissed: string[];
  /** Candidates still waiting or already accepted. */
  known: string[];
}

/**
 * The prompt of the pass: the session's messages with their reasons and the
 * options turned down, the scope globs it may use, and the veto lists.
 */
export function distillPrompt(
  input: CandidateInput,
  veto: CandidateVeto,
  language: string,
): string {
  const writing = language === "auto" ? "the conversation's language" : language;
  const messages = input.messages.flatMap((message) => [
    `- ${message.id}${message.label === undefined || message.label === message.id ? "" : ` (${message.label})`}: ${clip(message.title, 200)}`,
    ...(message.why === undefined ? [] : [`    why: ${clip(message.why, 400)}`]),
    ...(message.decidedBy === undefined ? [] : [`    decided by: ${message.decidedBy}`]),
    ...message.rejected.map((line) => `    rejected: ${clip(line, 300)}`),
    ...message.agentChoices.map((line) => `    agent chose: ${clip(line, 300)}`),
    ...(message.files.length === 0 ? [] : [`    files: ${message.files.slice(0, 10).join(", ")}`]),
  ]);
  const list = (title: string, items: readonly string[]) =>
    items.length === 0 ? [] : [title, ...items.map((item) => `- ${clip(item, 200)}`), ""];
  return [
    "You read one coding session and find the lasting architecture decisions it made, if any.",
    "A lasting decision binds later work: a layer or boundary, a dependency or library, a data format or schema, a public interface, a security model, a convention the code must keep. Most sessions make none; an empty list is the usual answer.",
    "",
    "Rules:",
    `- At most ${DISTILL_LIMIT} candidates, in ${writing}.`,
    "- Not a candidate: a one-off choice such as how a bug was fixed, a refactor's details, a rename, a test, a routine step, a matter of taste, or work still to do.",
    '- title: the decision itself, one line ("Y", not "Y instead of X"), at most 140 characters.',
    "- context: why it was needed, 1-3 sentences. decision: what was chosen and over what, present tense. consequences: its cost and what it makes harder.",
    "- scope: only globs from the list below, the ones the decision binds; an empty list when none fits.",
    "- sources: the ids of the messages the decision came from.",
    "- Never propose a decision an existing ADR already covers, or one the user dismissed or already has.",
    "",
    ...list("Existing ADRs (never propose these again):", veto.adrs),
    ...list("Dismissed by the user (never propose these again):", veto.dismissed),
    ...list("Already proposed or accepted (never propose these again):", veto.known),
    `Session ${input.sessionId} "${clip(input.title, 200)}"`,
    "Messages:",
    ...messages,
    "",
    "Scope globs you may use:",
    ...(input.scopes.length === 0 ? ["(none)"] : input.scopes.map((glob) => `- ${glob}`)),
    "",
    'Return only one JSON object, no code fences: {"candidates": [{"title": "...", "context": "...", "decision": "...", "consequences": "...", "scope": [], "sources": []}]}',
  ].join("\n");
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim())
    : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The model's answer, read leniently (a code fence is stripped, malformed rows
 * dropped). Scope keeps only globs from `input.scopes` and sources only the
 * session's messages (named by id or label): what the model makes up never reaches an ADR.
 */
export function parseDistillAnswer(answerText: string, input: CandidateInput): CandidateDraft[] {
  const answer = agentRecord(answerText);
  const raw = Array.isArray(answer.candidates) ? answer.candidates : [];
  // A source may come back as the id or as the message's label (`m3`): both name one id.
  const ids = new Map<string, string>();
  for (const message of input.messages) {
    if (message.label !== undefined) ids.set(message.label, message.id);
    ids.set(message.id, message.id);
  }
  const drafts: CandidateDraft[] = [];
  for (const row of raw) {
    if (typeof row !== "object" || row === null) continue;
    const fields = row as Record<string, unknown>;
    const title = text(fields.title).replace(/\s+/g, " ");
    const decision = text(fields.decision);
    if (title === "" || decision === "") continue;
    drafts.push({
      title,
      context: text(fields.context),
      decision,
      consequences: text(fields.consequences),
      scope: [...new Set(strings(fields.scope).filter((glob) => input.scopes.includes(glob)))],
      sources: [
        ...new Set(
          strings(fields.sources).flatMap((ref) => {
            const id = ids.get(ref);
            return id === undefined ? [] : [id];
          }),
        ),
      ],
    });
    if (drafts.length >= DISTILL_LIMIT) break;
  }
  return drafts;
}

/** What one pass produced: the model's candidates and the rows it added. */
export interface CaptureProposal {
  sessionId: string;
  sessionTitle: string;
  candidates: CandidateDraft[];
  /** Empty in a dry run. */
  added: CaptureItem[];
}

export interface DistillOptions {
  io: Io;
  /** Print the proposals and write nothing. */
  dryRun?: boolean | undefined;
  /** Stamp for the store; tests pin it. */
  now?: string | undefined;
  /** The agent the session ran on, which runs the pass; the default when unknown. */
  agent?: string | undefined;
}

/** The part of a recorded session the pass reads. */
export function sessionSource(record: Session): CandidateSourceSession {
  return {
    sessionId: record.sessionId,
    title: record.title,
    messages: buildMessages(record.nodes),
  };
}

/** The titles the prompt must not propose again. */
async function vetoFor(root: string, io: Io): Promise<CandidateVeto> {
  const gitRoot = (await findGitRoot(root)) ?? root;
  const store = await readCaptures(root, io.warn);
  return {
    adrs: (await loadAdrs(gitRoot, io.warn)).map((adr) => adr.title),
    dismissed: store.items.filter((item) => item.state === "dismissed").map((item) => item.title),
    known: store.items.filter((item) => item.state !== "dismissed").map((item) => item.title),
  };
}

/**
 * Runs the pass over one session and writes the result as `suggested` items.
 * The setting must be on and the session must have touched the code; otherwise
 * no model call happens and the result is undefined.
 */
export async function distillSession(
  root: string,
  session: CandidateSourceSession,
  opts: DistillOptions,
): Promise<CaptureProposal | undefined> {
  const config = await loadConfig(opts.io.env);
  if (!config.captures || !hasDecisionWork(session)) return undefined;
  const input = candidateInput(session);
  const prompt = distillPrompt(input, await vetoFor(root, opts.io), config.language);
  const candidates = parseDistillAnswer(
    await agentNamed(opts.agent).run(prompt, config.sideModel, opts.io.env, undefined, {
      root,
      kind: "captures",
    }),
    input,
  );
  const now = opts.now ?? opts.io.now();
  const added =
    opts.dryRun === true ? [] : await addCandidates(root, input.sessionId, candidates, now);
  return { sessionId: input.sessionId, sessionTitle: input.title, candidates, added };
}

/**
 * The session-end pass: one call over the just-closed record, behind the
 * session's own lock so two closures never run it twice. A busy lock and a
 * broken model answer are skipped, never fatal: the close pass has already
 * written the record. With `captures` off, or in agent-only mode where there is
 * no side pass, nothing happens.
 */
export async function distillAtClose(
  root: string,
  record: Session,
  io: Io,
): Promise<CaptureProposal | undefined> {
  const config = await loadConfig(io.env);
  if (!config.captures || config.recorder === "agent") return undefined;
  const session = sessionSource(record);
  if (!hasDecisionWork(session)) return undefined;
  let result: CaptureProposal | undefined;
  try {
    result = await withLock(
      projectPaths(root).lock(`captures-${record.sessionId}`),
      () => distillSession(root, session, { io, agent: record.agent }),
      { timeoutMs: 0 },
    );
  } catch (err) {
    if (err instanceof LockBusyError) return undefined;
    io.warn(`could not look for decision candidates: ${(err as Error).message}`);
    return undefined;
  }
  if ((result?.added.length ?? 0) > 0) {
    // The map is a snapshot of the store: write a fresh one so the Decisions
    // button appears without waiting for the next session.
    try {
      await buildProject({ dir: root, io, quiet: true });
    } catch {
      // The next build picks the list up; a failed rebuild is not this pass's error.
    }
  }
  return result;
}

/** A dry run's proposals as plain lines. */
export function formatProposal(proposal: CaptureProposal): string[] {
  const head = `Session ${proposal.sessionId} "${proposal.sessionTitle}":`;
  if (proposal.candidates.length === 0) return [`${head} no lasting decision`];
  return [
    head,
    ...proposal.candidates.map(
      (candidate) =>
        `  + ${candidate.title}${candidate.scope.length === 0 ? "" : `  (${candidate.scope.join(", ")})`}`,
    ),
  ];
}
