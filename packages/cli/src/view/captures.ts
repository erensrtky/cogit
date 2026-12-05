import type { ViewNode } from "./model.js";

/**
 * The input the decision-candidate pass reads. The record is the only source:
 * the messages of one session with what was decided and why, the options turned
 * down, and the files they touched. Scope is never left to the model: the
 * folders the session touched are turned into globs here, and the model may
 * only pick from that list.
 *
 * Kept free of Node imports, like the rest of `view/`.
 */

/** The part of a session the pass needs; an effective session fits as is. */
export interface CandidateSourceSession {
  sessionId: string;
  title: string;
  messages: readonly Pick<
    ViewNode,
    | "id"
    | "label"
    | "title"
    | "summary"
    | "why"
    | "decidedBy"
    | "alternatives"
    | "agentDecisions"
    | "commits"
    | "files"
    | "unsummarized"
  >[];
}

/** One recorded message as the prompt shows it. */
export interface CandidateMessage {
  /** The thought ref a candidate cites. */
  id: string;
  label?: string | undefined;
  title: string;
  why?: string | undefined;
  decidedBy?: string | undefined;
  /** Options turned down, `option: why`. */
  rejected: string[];
  /** Choices the agent made on its own, `title: why`. */
  agentChoices: string[];
  files: string[];
}

export interface CandidateInput {
  sessionId: string;
  title: string;
  messages: CandidateMessage[];
  /** The globs a candidate's scope may use, from the touched files' folders. */
  scopes: string[];
}

/** How many globs the prompt offers; a session that touched more is wide anyway. */
export const SCOPE_LIMIT = 20;

/**
 * A folder glob for each touched file (`src/db/pool.ts` → `src/db/**`), a file
 * at the top stays itself. Repeats and paths that leave the project are dropped.
 */
export function scopeGlobs(files: readonly string[], limit = SCOPE_LIMIT): string[] {
  const globs: string[] = [];
  for (const raw of files) {
    const file = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (file === "" || file.startsWith("/") || file.split("/").includes("..")) continue;
    const slash = file.lastIndexOf("/");
    const glob = slash < 0 ? file : `${file.slice(0, slash)}/**`;
    if (!globs.includes(glob)) globs.push(glob);
    if (globs.length >= limit) break;
  }
  return globs;
}

function flat(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

/** What one session gives the pass. */
export function candidateInput(session: CandidateSourceSession): CandidateInput {
  const recorded = session.messages.filter((message) => message.unsummarized !== true);
  const messages = recorded.map(
    (message): CandidateMessage => ({
      id: message.id,
      ...(message.label === undefined ? {} : { label: message.label }),
      title: flat(message.title),
      ...(flat(message.why) === "" ? {} : { why: flat(message.why) }),
      ...(message.decidedBy === undefined ? {} : { decidedBy: message.decidedBy }),
      rejected: (message.alternatives ?? []).map((alt) => `${flat(alt.option)}: ${flat(alt.why)}`),
      agentChoices: (message.agentDecisions ?? []).map(
        (choice) => `${flat(choice.title)}: ${flat(choice.why)}`,
      ),
      files: message.files ?? [],
    }),
  );
  return {
    sessionId: session.sessionId,
    title: session.title === "" ? session.sessionId : session.title,
    messages,
    scopes: scopeGlobs(messages.flatMap((message) => message.files)),
  };
}

/**
 * Whether the session is worth a model call: a lasting decision leaves a mark
 * in the code, so a session with no message that touched a file or landed a
 * commit costs nothing.
 */
export function hasDecisionWork(session: CandidateSourceSession): boolean {
  return session.messages.some(
    (message) =>
      message.unsummarized !== true &&
      ((message.files?.length ?? 0) > 0 || (message.commits?.length ?? 0) > 0),
  );
}
