import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadAdrs } from "./adr.js";
import { agentNamed } from "./agents/index.js";
import { agentRecord } from "./commands/backfill.js";
import { findGitRoot } from "./git.js";
import type { Io } from "./io.js";
import { parseRules, type RulesSettings, readRulesText } from "./rules.js";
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

const exec = promisify(execFile);

/**
 * The decision and rule-candidate pass: one headless side-model call over a
 * session that touched the code, proposing at most three lasting decisions or
 * rules it made. The user writes one from its branch's pull request band, which
 * turns a decision into a `proposed` ADR and a rule into a line in the rules
 * file, or dismisses it. The pass never writes either file itself.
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

/** What the prompt must never propose again: titles of ADRs, rules and earlier candidates. */
export interface CandidateVeto {
  adrs: string[];
  rules: string[];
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
    "You read one coding session and find the lasting architecture decisions and rules it made, if any.",
    "A lasting decision binds later work: a layer or boundary, a dependency or library, a data format or schema, a public interface, a security model, a convention the code must keep. A rule is the same binding written as one sentence the code can be checked against. Most sessions make none; an empty list is the usual answer.",
    "",
    "Rules:",
    `- At most ${DISTILL_LIMIT} candidates in total, in ${writing}, each either a decision or a rule.`,
    "- Not a candidate: a one-off choice such as how a bug was fixed, a refactor's details, a rename, a test, a routine step, a matter of taste, or work still to do.",
    '- A decision: kind "decision", with title, context, decision, consequences, scope and sources as below.',
    '- A rule: kind "rule", with text (one checkable sentence: "X cannot happen", "Y is always Z"; never a preference or a goal) and source (the ADR, spec item or task it comes from, when one names it). A rule needs no scope.',
    "- title / text: the decision or rule itself, one line, at most 140 characters.",
    "- context: why it was needed, 1-3 sentences. decision: what was chosen and over what, present tense. consequences: its cost and what it makes harder.",
    "- scope: only globs from the list below, the ones the decision binds; an empty list when none fits.",
    "- sources: the ids of the messages the decision came from.",
    "- Never propose a decision an existing ADR already covers, a rule the repository already has, or anything the user dismissed or already has.",
    "",
    ...list("Existing ADRs (never propose these again):", veto.adrs),
    ...list("Existing rules (never propose these again):", veto.rules),
    ...list("Dismissed by the user (never propose these again):", veto.dismissed),
    ...list("Already proposed or accepted (never propose these again):", veto.known),
    `Session ${input.sessionId} "${clip(input.title, 200)}"`,
    "Messages:",
    ...messages,
    "",
    "Scope globs you may use:",
    ...(input.scopes.length === 0 ? ["(none)"] : input.scopes.map((glob) => `- ${glob}`)),
    "",
    'Return only one JSON object, no code fences: {"candidates": [{"kind": "decision", "title": "...", "context": "...", "decision": "...", "consequences": "...", "scope": [], "sources": []}, {"kind": "rule", "text": "...", "source": "ADR-0004"}]}',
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
 * dropped). A row is a decision unless its kind says rule; a missing kind keeps
 * the older meaning. Scope keeps only globs from `input.scopes` and sources only
 * the session's messages (named by id or label): what the model makes up never
 * reaches a file.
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
    const kind = fields.kind === "rule" ? "rule" : "decision";
    const title = text(kind === "rule" ? (fields.text ?? fields.title) : fields.title).replace(
      /\s+/g,
      " ",
    );
    const decision = kind === "rule" ? "" : text(fields.decision);
    if (title === "" || (kind === "decision" && decision === "")) continue;
    const source = kind === "rule" ? text(fields.source) : "";
    drafts.push({
      kind,
      title,
      context: kind === "rule" ? "" : text(fields.context),
      decision,
      consequences: kind === "rule" ? "" : text(fields.consequences),
      scope:
        kind === "rule"
          ? []
          : [...new Set(strings(fields.scope).filter((glob) => input.scopes.includes(glob)))],
      sources: [
        ...new Set(
          strings(fields.sources).flatMap((ref) => {
            const id = ids.get(ref);
            return id === undefined ? [] : [id];
          }),
        ),
      ],
      ...(source === "" ? {} : { ruleSource: source }),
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
  /** The branch the session ran on; a candidate is offered only there. */
  branch?: string | undefined;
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
async function vetoFor(root: string, io: Io, settings: RulesSettings): Promise<CandidateVeto> {
  const gitRoot = (await findGitRoot(root)) ?? root;
  const store = await readCaptures(root, io.warn);
  const rulesText = await readRulesText(gitRoot, settings, io.env);
  return {
    adrs: (await loadAdrs(gitRoot, io.warn)).map((adr) => adr.title),
    rules:
      rulesText === undefined
        ? []
        : parseRules(rulesText, settings.idPattern).rules.map((rule) => rule.text),
    dismissed: store.items.filter((item) => item.state === "dismissed").map((item) => item.title),
    known: store.items.filter((item) => item.state !== "dismissed").map((item) => item.title),
  };
}

/**
 * The branch checked out in `dir`, or "" on a detached HEAD and outside git. A
 * candidate keeps it so the pull request view of that branch, and only that
 * one, offers it.
 */
export async function currentBranch(dir: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await exec("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], {
      env,
    });
    const name = String(stdout).trim();
    return name === "HEAD" ? "" : name.slice(0, 300);
  } catch {
    return "";
  }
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
  const prompt = distillPrompt(input, await vetoFor(root, opts.io, config.rules), config.language);
  const candidates = parseDistillAnswer(
    await agentNamed(opts.agent).run(prompt, config.sideModel, opts.io.env, undefined, {
      root,
      kind: "captures",
    }),
    input,
  );
  const now = opts.now ?? opts.io.now();
  const added =
    opts.dryRun === true
      ? []
      : await addCandidates(root, input.sessionId, candidates, now, opts.branch ?? "");
  return { sessionId: input.sessionId, sessionTitle: input.title, candidates, added };
}

/**
 * The session-end pass: one call over the just-closed record, behind the
 * session's own lock so two closures never run it twice. A busy lock and a
 * broken model answer are skipped, never fatal: the close pass has already
 * written the record. With `captures` off, or in agent-only mode where there is
 * no side pass, nothing happens. The branch the session ran on is stamped on
 * the candidates; the Pull request view asks for them on every visit, so no map
 * rebuild is needed.
 */
export async function distillAtClose(
  root: string,
  record: Session,
  io: Io,
  opts: { branch?: string | undefined } = {},
): Promise<CaptureProposal | undefined> {
  const config = await loadConfig(io.env);
  if (!config.captures || config.recorder === "agent") return undefined;
  const session = sessionSource(record);
  if (!hasDecisionWork(session)) return undefined;
  try {
    return await withLock(
      projectPaths(root).lock(`captures-${record.sessionId}`),
      () =>
        distillSession(root, session, {
          io,
          agent: record.agent,
          ...(opts.branch === undefined ? {} : { branch: opts.branch }),
        }),
      { timeoutMs: 0 },
    );
  } catch (err) {
    if (err instanceof LockBusyError) return undefined;
    io.warn(`could not look for decision candidates: ${(err as Error).message}`);
    return undefined;
  }
}

/** A dry run's proposals as plain lines. */
export function formatProposal(proposal: CaptureProposal): string[] {
  const head = `Session ${proposal.sessionId} "${proposal.sessionTitle}":`;
  if (proposal.candidates.length === 0) return [`${head} no lasting decision`];
  return [
    head,
    ...proposal.candidates.map(
      (candidate) =>
        `  + ${candidate.kind === "rule" ? "rule: " : ""}${candidate.title}${candidate.scope === undefined || candidate.scope.length === 0 ? "" : `  (${candidate.scope.join(", ")})`}`,
    ),
  ];
}
