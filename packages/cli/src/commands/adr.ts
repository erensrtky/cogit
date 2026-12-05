import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  ADR_DIRS,
  type Adr,
  type AdrDraft,
  type AdrLint,
  adrFormatText,
  lintAdr,
  loadAdrs,
  parseDraftBody,
  type WrittenAdr,
  writeAdr,
} from "../adr.js";
import { findGitRoot } from "../git.js";
import { CliError, type Io } from "../io.js";
import { thoughtsForCommits } from "./blame.js";
import { openProject, shortHash } from "./log.js";

const exec = promisify(execFile);

/**
 * `cogit adr`: the repository's architecture decision records with the
 * conversation that produced each one. The origin is the `Thought:` trailer of
 * the commit that first added the file, resolved through the same walk `why`
 * uses. `adr new` writes a `proposed` ADR, `adr lint` checks one's form and
 * `adr format` prints the rules; cogit never accepts an ADR or commits one.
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

/** The repository's top, or the directory itself outside git. */
async function topOf(dir: string): Promise<string> {
  return (await findGitRoot(resolve(dir))) ?? resolve(dir);
}

/** `cogit adr format`: the format and its rules, for skills and agents to read. */
export function adrFormat(io: Io): void {
  for (const line of adrFormatText().split("\n")) io.out(line);
}

export interface AdrNewOptions {
  dir: string;
  io: Io;
  title: string;
  /** Comma-separated globs. */
  scope?: string;
  /** Comma-separated ADR numbers this one replaces. */
  supersedes?: string;
  /** The sections, as `## Context` / `## Decision` / `## Consequences` text; empty writes empty sections. */
  body?: string;
}

function commaList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((item) => item.trim().replace(/^`|`$/g, ""))
    .filter((item) => item !== "");
}

/** A draft from a title, the comma lists and a piped body. */
export function draftFrom(
  title: string,
  scope: string | undefined,
  supersedes: string | undefined,
  body: string | undefined,
): AdrDraft {
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean === "") throw new CliError("an ADR needs a title");
  return {
    title: clean,
    scope: commaList(scope),
    supersedes: commaList(supersedes).map((id) => /\d+/.exec(id)?.[0] ?? id),
    ...parseDraftBody(body ?? ""),
  };
}

/** `cogit adr new`: writes the next ADR as `proposed` and prints its path. */
export async function adrNew(opts: AdrNewOptions): Promise<WrittenAdr> {
  const gitRoot = await topOf(opts.dir);
  const draft = draftFrom(opts.title, opts.scope, opts.supersedes, opts.body);
  const written = await writeAdr(gitRoot, draft, opts.io.now().slice(0, 10), opts.io.warn);
  opts.io.out(written.file);
  return written;
}

/** The repository's files, for the scope warning; none outside git. */
async function trackedFiles(gitRoot: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  try {
    const { stdout } = await exec("git", ["-C", gitRoot, "ls-files", "-z"], {
      env,
      maxBuffer: 64 * 1024 * 1024,
    });
    return String(stdout).split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * `cogit adr lint <file>`: `✗` lines for errors, `⚠` for warnings, and a `✓`
 * line when the form is valid. The caller sets exit code 1 on errors. The
 * `## Check` command is never run: running sh out of a file is `./qa`'s job.
 */
export async function adrLint(opts: { dir: string; io: Io; file: string }): Promise<AdrLint> {
  const gitRoot = await topOf(opts.dir);
  const path = isAbsolute(opts.file) ? opts.file : resolve(opts.dir, opts.file);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new CliError(`cannot read ${opts.file}`);
  }
  const rel = relative(gitRoot, path).split("\\").join("/");
  const result = lintAdr(
    text,
    rel,
    await loadAdrs(gitRoot, opts.io.warn),
    await trackedFiles(gitRoot, opts.io.env),
  );
  for (const error of result.errors) opts.io.out(`✗ ${error}`);
  for (const warning of result.warnings) opts.io.out(`⚠ ${warning}`);
  if (result.errors.length === 0)
    opts.io.out(`✓ ${oneLine(result.adr.title)} (${result.adr.status}): the format is valid`);
  return result;
}
