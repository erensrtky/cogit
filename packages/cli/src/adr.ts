import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

/**
 * The repository's architecture decision records (ADRs), read and never
 * written: cogit links a line of code to the conversation behind it, and an ADR
 * whose scope covers that line is the lasting decision the line lives under.
 * `why`, `pr` and `adr` share this one reader.
 *
 * Three formats are read: start-project's (`# NNNN Title` with `- Status:`,
 * `- Scope:`, `- Supersedes:` lines, Turkish names too), MADR (YAML front
 * matter with `status:`) and Nygard (a `## Status` section). Every field falls
 * back to a default when it cannot be read, so a broken ADR never breaks a
 * command.
 */

export type AdrStatus = "proposed" | "accepted" | "superseded";
export type AdrFormat = "start-project" | "madr" | "nygard";

export interface Adr {
  /** The number the file name starts with (`0003`). */
  id: string;
  /** Repository-relative, with `/`. */
  file: string;
  title: string;
  status: AdrStatus;
  /** Repository-relative globs; empty means context only, bound to no file. */
  scope: string[];
  /** The ids this ADR replaces. */
  supersedes: string[];
  format: AdrFormat;
}

/** Where ADRs are looked for, relative to the repository's top. */
export const ADR_DIRS = ["docs/adr", "docs/decisions", "doc/adr"] as const;

/** An ADR file: a Markdown file whose name starts with its number, in one of {@link ADR_DIRS}. */
export function isAdrPath(path: string): boolean {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return false;
  const dir = path.slice(0, slash);
  const name = path.slice(slash + 1);
  return (ADR_DIRS as readonly string[]).includes(dir) && /^\d+.*\.md$/i.test(name);
}

/** The front matter between the leading `---` lines, or undefined when there is none. */
function frontMatter(text: string): { yaml: string; body: string } | undefined {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match === null) return undefined;
  return { yaml: match[1] ?? "", body: text.slice(match[0].length) };
}

/** A top-level `key: value` of simple YAML, unquoted; undefined when missing. */
function yamlValue(yaml: string, key: string): string | undefined {
  const match = new RegExp(`^${key}\\s*:\\s*(.*?)\\s*$`, "im").exec(yaml);
  if (match === null) return undefined;
  return unquote(match[1] ?? "");
}

function unquote(value: string): string {
  return value
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
}

/** A `- Name: value` line (bold and Turkish names allowed), the way start-project writes them. */
function field(text: string, ...names: string[]): string | undefined {
  for (const name of names) {
    const match = new RegExp(
      `^\\s*[-*]?\\s*(?:\\*\\*)?${name}(?:\\*\\*)?\\s*:(?:\\*\\*)?\\s*(.+?)\\s*$`,
      "im",
    ).exec(text);
    if (match !== null) return match[1];
  }
  return undefined;
}

/** The first non-empty line under `## <name>`, or undefined. */
function sectionFirstLine(text: string, name: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^##\\s+${name}\\s*$`, "i").test(line));
  if (start < 0) return undefined;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) return undefined;
    if (line.trim() !== "") return line.trim();
  }
  return undefined;
}

/**
 * The first word of a status, as one of the three. Deprecated and rejected
 * decisions bind nothing, like superseded ones; anything else, or nothing, is
 * proposed.
 */
function toStatus(raw: string | undefined): AdrStatus {
  const word = (raw ?? "")
    .replace(/[`*_"']/g, "")
    .trim()
    .toLowerCase()
    .split(/\s+/)[0];
  if (word === "accepted" || word === "superseded") return word;
  if (word === "deprecated" || word === "rejected") return "superseded";
  return "proposed";
}

/** A comma list, or a YAML inline list (`[a, b]`), without quotes or backticks. */
function list(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const inner = raw.trim().replace(/^\[(.*)\]$/, "$1");
  return inner
    .split(",")
    .map(unquote)
    .filter((item) => item !== "");
}

function adrIds(raw: string | undefined): string[] {
  return list(raw).map((item) => /\d+/.exec(item)?.[0] ?? item);
}

/** `# 0003 Title`, `# 3. Title`, `# ADR-0003: Title` → `Title`. */
function cleanTitle(line: string): string {
  return line.replace(/^(?:ADR[-\s]?)?\d+\s*[.:)-]?\s+/i, "").trim();
}

/** One ADR from its text. Never throws: a missing field takes its default. */
export function parseAdr(text: string, file: string): Adr {
  const name = basename(file);
  const id = /^(\d+)/.exec(name)?.[1] ?? name.replace(/\.md$/i, "");
  const front = frontMatter(text);
  const body = front?.body ?? text;
  const nygardStatus = sectionFirstLine(body, "Status");
  const format: AdrFormat =
    front !== undefined ? "madr" : nygardStatus !== undefined ? "nygard" : "start-project";

  const heading = body.split(/\r?\n/).find((line) => /^#\s+\S/.test(line));
  const title =
    (front === undefined ? undefined : yamlValue(front.yaml, "title")) ??
    (heading === undefined ? "" : cleanTitle(heading.replace(/^#\s+/, "")));

  const status = toStatus(
    (front === undefined ? undefined : yamlValue(front.yaml, "status")) ??
      nygardStatus ??
      field(body, "Durum", "Status"),
  );
  const scope = list(
    (front === undefined ? undefined : yamlValue(front.yaml, "scope")) ??
      field(body, "Kapsam", "Scope"),
  );
  const supersedes = adrIds(
    (front === undefined ? undefined : yamlValue(front.yaml, "supersedes")) ??
      field(body, "Yerine", "Supersedes"),
  );
  return {
    id,
    file,
    title: title === "" ? name.replace(/\.md$/i, "") : title,
    status,
    scope,
    supersedes,
    format,
  };
}

/**
 * Every ADR in the repository at `gitRoot`, ordered by directory then file
 * name. A missing directory is no ADRs; a file that cannot be read is skipped
 * with one `warn` line.
 */
export async function loadAdrs(gitRoot: string, warn?: (line: string) => void): Promise<Adr[]> {
  const adrs: Adr[] = [];
  for (const dir of ADR_DIRS) {
    let names: string[];
    try {
      names = await readdir(join(gitRoot, dir));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const file = `${dir}/${name}`;
      if (!isAdrPath(file)) continue;
      try {
        adrs.push(parseAdr(await readFile(join(gitRoot, dir, name), "utf8"), file));
      } catch (err) {
        warn?.(`skipped ${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return adrs;
}

/**
 * A repository-relative glob as a RegExp: `**` spans directories, `*` and `?`
 * stay inside one. A pattern without wildcards also matches everything under
 * it, so `src/db` covers `src/db/pool.ts`.
 */
export function globToRegExp(glob: string): RegExp {
  const pattern = glob.trim().replace(/^\.\//, "").replace(/^\/+/, "");
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "*" && pattern[i + 1] === "*") {
      const before = i === 0 || pattern[i - 1] === "/";
      const after = pattern[i + 2];
      if (before && after === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  if (!/[*?]/.test(pattern)) source += "(?:/.*)?";
  return new RegExp(`^${source}$`);
}

/** Whether the ADR's scope covers `path` (repository-relative). */
export function covers(adr: Adr, path: string): boolean {
  return adr.scope.some((glob) => glob.trim() !== "" && globToRegExp(glob).test(path));
}

/** The ADRs still in force whose scope covers `path`: superseded ones are left out. */
export function adrsCovering(adrs: readonly Adr[], path: string): Adr[] {
  return adrs.filter((adr) => adr.status !== "superseded" && covers(adr, path));
}

/** One line for an ADR: `ADR 0003 Title`, marked when only proposed. */
export function adrLine(adr: Pick<Adr, "id" | "title" | "status">): string {
  const title = adr.title.replace(/\s+/g, " ").trim();
  return `ADR ${adr.id} ${title}${adr.status === "proposed" ? " (proposed)" : ""}`;
}
