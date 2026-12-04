import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { ADR_DIRS, type Adr, loadAdrs } from "../adr.js";
import { findGitRoot } from "../git.js";
import { CliError, type Io } from "../io.js";
import { thoughtsForCommits } from "./blame.js";
import { openProject, shortHash } from "./log.js";

const exec = promisify(execFile);

/**
 * `cogit adr`: the repository's architecture decision records with the
 * conversation that produced each one. cogit only reads ADRs; the origin is the
 * `Thought:` trailer of the commit that first added the file, resolved through
 * the same walk `why` uses.
 */

/** The message behind an ADR's first commit. */
export interface AdrOrigin {
  messageId: string;
  label: string;
  sessionId: string;
  title: string;
}

export interface AdrEntry extends Adr {
  origin: AdrOrigin | null;
}

/** The `--json` shape; `version` changes only when a field is removed or changes meaning. */
export interface AdrList {
  version: 1;
  adrs: AdrEntry[];
}

export interface AdrOptions {
  dir: string;
  io: Io;
  json?: boolean;
}

/**
 * The commit that first added `file`, oldest first. No `--follow`: its rename
 * guess can name a commit that added some other file.
 */
async function addingCommit(
  gitRoot: string,
  file: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const { stdout } = await exec(
      "git",
      ["-C", gitRoot, "log", "--diff-filter=A", "--format=%H", "--", file],
      { env },
    );
    const hashes = String(stdout).trim().split("\n").filter(Boolean);
    return hashes.at(-1);
  } catch {
    return undefined;
  }
}

/** Each ADR with the recorded message behind its first commit, or null when there is none. */
export async function collectAdrs(
  root: string,
  gitRoot: string,
  env: NodeJS.ProcessEnv,
  warn?: (line: string) => void,
): Promise<AdrEntry[]> {
  const adrs = await loadAdrs(gitRoot, warn);
  const commits = await Promise.all(adrs.map((adr) => addingCommit(gitRoot, adr.file, env)));
  const known = [...new Set(commits.filter((hash): hash is string => hash !== undefined))];
  const thoughts = known.length === 0 ? [] : await thoughtsForCommits(root, known, env, warn);
  return adrs.map((adr, i) => {
    const commit = commits[i];
    const thought = commit === undefined ? undefined : thoughts.find((t) => t.commit === commit);
    return {
      ...adr,
      origin:
        thought === undefined
          ? null
          : {
              messageId: thought.messageId,
              label: thought.label,
              sessionId: thought.sessionId,
              title: thought.title,
            },
    };
  });
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The plain-text list: one block per ADR. */
export function formatAdrs(entries: readonly AdrEntry[]): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    if (lines.length > 0) lines.push("");
    lines.push(`${entry.id}  ${entry.status}  ${oneLine(entry.title)}`);
    lines.push(`  file: ${entry.file}`);
    lines.push(
      `  scope: ${entry.scope.length === 0 ? "— (context only)" : entry.scope.join(", ")}`,
    );
    if (entry.supersedes.length > 0) lines.push(`  supersedes: ${entry.supersedes.join(", ")}`);
    if (entry.origin !== null) {
      const { origin } = entry;
      lines.push(
        `  from: ${shortHash(origin.messageId)}  ${origin.sessionId.slice(0, 8)}:${origin.label}  ${oneLine(origin.title)}`,
      );
    }
  }
  return lines;
}

/** `cogit adr`: lists the repository's ADRs, as text or `--json`. */
export async function adr(opts: AdrOptions): Promise<AdrList> {
  const root = await openProject(opts.dir);
  const gitRoot = await findGitRoot(resolve(opts.dir));
  if (gitRoot === undefined) throw new CliError("not in a git repository");
  const list: AdrList = {
    version: 1,
    adrs: await collectAdrs(root, gitRoot, opts.io.env, opts.io.warn),
  };
  if (opts.json === true) {
    opts.io.out(JSON.stringify(list, null, 2));
    return list;
  }
  if (list.adrs.length === 0) {
    opts.io.out(`No ADRs found in ${ADR_DIRS.join(", ")}.`);
    return list;
  }
  for (const line of formatAdrs(list.adrs)) opts.io.out(line);
  return list;
}
