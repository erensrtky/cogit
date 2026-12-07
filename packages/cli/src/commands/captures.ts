import { findSession } from "../agents/index.js";
import { currentBranch, distillSession, formatProposal } from "../captures.js";
import { findGitRoot } from "../git.js";
import { CliError, type Io } from "../io.js";
import {
  acceptCandidate,
  type CaptureItem,
  type Captures,
  CaptureTransitionError,
  dismissCandidate,
  readCaptures,
  UnknownCaptureError,
} from "../store/captures.js";
import { loadAllSessions, loadConfig } from "../store/stores.js";
import { hasDecisionWork } from "../view/captures.js";
import { timeSince } from "../view/inbox.js";
import {
  type EffectiveSession,
  loadEffectiveSessions,
  openProject,
  selectSessions,
} from "./log.js";

/**
 * `cogit adr candidates`, `adr accept` and `adr dismiss`: the lasting decisions
 * the side model found at session end, waiting for the user. Accepting one
 * writes it as a `proposed` ADR; the map's Accept takes the same path, so the
 * two never disagree. `cogit captures distill` runs the pass by hand for
 * sessions that ended before the setting was on. `cogit captures` itself is the
 * old name, kept for one release.
 */

export interface CandidatesOptions {
  dir: string;
  io: Io;
  json?: boolean | undefined;
  /** The reference time for "how old"; tests pin it. */
  now?: string | undefined;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** `sessionId` → the session's title, or its id when the record has none yet. */
async function sessionTitles(
  root: string,
  warn: (message: string) => void,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  for (const session of await loadAllSessions(root, warn)) {
    titles.set(session.sessionId, session.title || session.sessionId);
  }
  return titles;
}

function newestFirst(a: CaptureItem, b: CaptureItem): number {
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

function itemLines(item: CaptureItem, titles: ReadonlyMap<string, string>, now: string): string[] {
  const source = titles.get(item.source.sessionId) ?? item.source.sessionId;
  const age = timeSince(item.updatedAt, now);
  const meta = age === "" ? source : `${source} · ${age} ago`;
  const kind = item.kind === "rule" ? "rule  " : "";
  const lines = [`${item.id}  ${kind}${oneLine(item.title)}  (${meta})`];
  const written = item.adrFile ?? item.ruleFile;
  if (item.state === "accepted" && written !== undefined) lines.push(`  → ${written}`);
  else if (item.scope.length > 0) lines.push(`  scope: ${item.scope.join(", ")}`);
  return lines;
}

/**
 * The list in two sections: candidates waiting for the user and the last ten
 * accepted ones with their ADR. Dismissed candidates stay out of the reading
 * view.
 */
export function formatCandidates(
  store: Captures,
  titles: ReadonlyMap<string, string> = new Map(),
  now = new Date().toISOString(),
): string[] {
  const of = (state: CaptureItem["state"]): CaptureItem[] =>
    store.items.filter((item) => item.state === state).sort(newestFirst);
  const section = (title: string, items: CaptureItem[]): string[] =>
    items.length === 0
      ? []
      : [title, ...items.flatMap((item) => itemLines(item, titles, now).map((l) => `  ${l}`))];
  const lines = [
    ...section("To review", of("suggested")),
    ...section("Accepted", of("accepted").slice(0, 10)),
  ];
  return lines.length === 0 ? ["No decision candidates."] : lines;
}

/** `cogit adr candidates`; returns the store for tests and JSON callers. */
export async function candidates(opts: CandidatesOptions): Promise<Captures> {
  const root = await openProject(opts.dir);
  const store = await readCaptures(root, opts.io.warn);
  if (opts.json === true) {
    opts.io.out(JSON.stringify(store, null, 2));
    return store;
  }
  const titles = await sessionTitles(root, opts.io.warn);
  for (const line of formatCandidates(store, titles, opts.now ?? opts.io.now())) opts.io.out(line);
  return store;
}

function userError(err: unknown, id: string): never {
  if (err instanceof UnknownCaptureError) throw new CliError(`no decision candidate ${id}`);
  if (err instanceof CaptureTransitionError)
    throw new CliError(`candidate ${id} was already ${err.from}`);
  throw err;
}

/** `cogit adr accept <id>`: writes a decision as a `proposed` ADR, a rule into the rules file, and prints the path. */
export async function acceptCandidateCommand(
  dir: string,
  id: string,
  io: Io,
): Promise<CaptureItem> {
  const root = await openProject(dir);
  const gitRoot = (await findGitRoot(root)) ?? root;
  const settings = (await loadConfig(io.env)).rules;
  try {
    const item = await acceptCandidate(root, gitRoot, id, io.now(), settings);
    io.out(item.adrFile ?? item.ruleFile ?? "");
    return item;
  } catch (err) {
    return userError(err, id);
  }
}

/** `cogit adr dismiss <id>`: the candidate leaves the list and is never proposed again. */
export async function dismissCandidateCommand(
  dir: string,
  id: string,
  io: Io,
): Promise<CaptureItem> {
  const root = await openProject(dir);
  try {
    const item = await dismissCandidate(root, id, io.now());
    io.out(`dismissed ${item.id}: ${oneLine(item.title)}`);
    return item;
  } catch (err) {
    return userError(err, id);
  }
}

/** What `cogit captures done` says now that there is nothing to close. */
export const CAPTURES_DONE_GONE =
  "Tasks became decision candidates, which are accepted or dismissed, never closed: " +
  "use `cogit adr accept <id>` or `cogit adr dismiss <id>`";

/** The one line every `cogit captures` command prints first, for one release. */
export function capturesDeprecated(io: Io, instead: string): void {
  io.warn(`\`cogit captures\` is deprecated and goes in the next release; use \`${instead}\``);
}

export interface DistillOptions {
  dir: string;
  io: Io;
  /** Only this session (id or unambiguous prefix). */
  session?: string | undefined;
  /** Every session that touched the code; the default is the newest one. */
  all?: boolean | undefined;
  /** Print the proposals and write nothing. */
  dryRun?: boolean | undefined;
  now?: string | undefined;
}

/** The pass over one effective session, reusing the records already read. */
async function distillOne(
  root: string,
  entry: EffectiveSession,
  opts: DistillOptions,
): Promise<void> {
  const session = {
    sessionId: entry.session.sessionId,
    title: entry.session.title,
    messages: entry.messages,
  };
  if (!hasDecisionWork(session)) {
    opts.io.out(`session ${session.sessionId} touched no file; nothing to look at`);
    return;
  }
  // The branch the session ran on, read where it ran: the candidate is offered
  // only in that branch's pull request.
  const found = await findSession(entry.session.sessionId, opts.io.env);
  const cwd = found === null ? root : ((await found.agent.readSessionCwd(found.file)) ?? root);
  const branch = await currentBranch(cwd, opts.io.env);
  const result = await distillSession(root, session, {
    io: opts.io,
    agent: entry.session.agent,
    branch,
    ...(opts.dryRun === undefined ? {} : { dryRun: opts.dryRun }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  if (result === undefined) return;
  if (opts.dryRun === true) {
    for (const line of formatProposal(result)) opts.io.out(line);
    return;
  }
  const added = result.added;
  if (added.length === 0) {
    opts.io.out(`no new candidate from session ${session.sessionId}`);
    return;
  }
  const kinds = added.filter((item) => item.kind === "rule").length;
  const summary =
    kinds === 0
      ? `${added.length} decision candidate${added.length === 1 ? "" : "s"}`
      : kinds === added.length
        ? `${added.length} rule candidate${added.length === 1 ? "" : "s"}`
        : `${added.length} candidates (${kinds} rule${kinds === 1 ? "" : "s"})`;
  opts.io.out(`found ${summary} in session ${session.sessionId}`);
  for (const item of added)
    opts.io.out(`  ${item.id}  ${item.kind === "rule" ? "rule  " : ""}${item.title}`);
}

/**
 * `cogit captures distill`: runs the same pass by hand. One selected session,
 * every session, or the newest session by default. With `--dry-run` nothing is
 * written.
 */
export async function distill(opts: DistillOptions): Promise<void> {
  const root = await openProject(opts.dir);
  const config = await loadConfig(opts.io.env);
  if (!config.captures) {
    throw new CliError(
      "decision candidates are off; turn them on with `cogit config set captures true`",
    );
  }
  const sessions = await loadEffectiveSessions(root, opts.io);
  if (opts.session !== undefined) {
    const selected = selectSessions(sessions, opts.session);
    for (const entry of selected) await distillOne(root, entry, opts);
    return;
  }
  if (opts.all === true) {
    for (const entry of sessions) await distillOne(root, entry, opts);
    return;
  }
  const newest = [...sessions].sort((a, b) =>
    b.session.updatedAt.localeCompare(a.session.updatedAt),
  )[0];
  if (newest === undefined) {
    opts.io.out("this project has no recorded session to look at");
    return;
  }
  await distillOne(root, newest, opts);
}
