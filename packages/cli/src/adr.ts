import { mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";

/**
 * The repository's architecture decision records (ADRs): cogit links a line of
 * code to the conversation behind it, and an ADR whose scope covers that line
 * is the lasting decision the line lives under. `why`, `pr` and `adr` share
 * this one reader; `adr new` writes through the same format table, always as
 * `proposed` (a person accepts a decision, never cogit).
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

/**
 * The one definition of the three formats: the names a field or section is
 * read under (Turkish ones too), and the names each format is written with.
 * The reader, the writer, `adr format` and `adr lint` all use this table.
 */
export const ADR_FIELDS = {
  status: ["Durum", "Status"],
  scope: ["Kapsam", "Scope"],
  supersedes: ["Yerine", "Supersedes"],
} as const;

export type AdrSection = "context" | "decision" | "consequences" | "check";

/** The section headings read as each part, lower-case. */
export const ADR_SECTION_NAMES: Record<AdrSection, readonly string[]> = {
  context: ["context", "context and problem statement", "bağlam"],
  decision: ["decision", "decision outcome", "karar"],
  consequences: ["consequences", "sonuçlar"],
  check: ["check", "kontrol"],
};

/** The headings each format writes its sections under. */
export const ADR_LAYOUTS: Record<AdrFormat, Record<AdrSection, string>> = {
  "start-project": {
    context: "Context",
    decision: "Decision",
    consequences: "Consequences",
    check: "Check",
  },
  madr: {
    context: "Context and Problem Statement",
    decision: "Decision Outcome",
    consequences: "Consequences",
    check: "Check",
  },
  nygard: {
    context: "Context",
    decision: "Decision",
    consequences: "Consequences",
    check: "Check",
  },
};

/** The status words an ADR may carry; the first three are the ones that count. */
const STATUS_WORDS = ["proposed", "accepted", "superseded", "deprecated", "rejected"];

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

/** The status as written, from front matter, a `## Status` section or a `- Status:` line. */
function rawStatus(text: string): string | undefined {
  const front = frontMatter(text);
  const body = front?.body ?? text;
  return (
    (front === undefined ? undefined : yamlValue(front.yaml, "status")) ??
    sectionFirstLine(body, "Status") ??
    field(body, ...ADR_FIELDS.status)
  );
}

/** The title from front matter or the first `# ` heading, number removed; undefined when neither. */
function rawTitle(text: string): string | undefined {
  const front = frontMatter(text);
  const fromFront = front === undefined ? undefined : yamlValue(front.yaml, "title");
  if (fromFront !== undefined && fromFront !== "") return fromFront;
  const heading = (front?.body ?? text).split(/\r?\n/).find((line) => /^#\s+\S/.test(line));
  if (heading === undefined) return undefined;
  const title = cleanTitle(heading.replace(/^#\s+/, ""));
  return title === "" ? undefined : title;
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

  const status = toStatus(rawStatus(text));
  const scope = list(
    (front === undefined ? undefined : yamlValue(front.yaml, "scope")) ??
      field(body, ...ADR_FIELDS.scope),
  );
  const supersedes = adrIds(
    (front === undefined ? undefined : yamlValue(front.yaml, "supersedes")) ??
      field(body, ...ADR_FIELDS.supersedes),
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

/* ------------------------------------------------------------------------ */
/* Writing: `adr new`, `adr format`, `adr lint`.                             */
/* ------------------------------------------------------------------------ */

/** The `## Heading` sections of a text, keyed by lower-case heading, bodies trimmed. */
export function adrSections(text: string): Map<string, string> {
  const out = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      current = [];
      out.set((heading[1] as string).toLowerCase(), current);
    } else current?.push(line);
  }
  return new Map([...out].map(([name, lines]) => [name, lines.join("\n").trim()]));
}

/** The body of one part under any of the names it is read as, or undefined. */
function sectionOf(sections: Map<string, string>, part: AdrSection): string | undefined {
  for (const name of ADR_SECTION_NAMES[part]) {
    const body = sections.get(name);
    if (body !== undefined) return body;
  }
  return undefined;
}

/** What `adr new` writes: everything but the number, which the directory decides. */
export interface AdrDraft {
  title: string;
  scope: string[];
  supersedes: string[];
  context: string;
  decision: string;
  consequences: string;
  /** The `## Check` body as given (a ```sh block); empty leaves the section out. */
  check: string;
}

/**
 * A draft body from text, the way a skill pipes it in: `## Context`,
 * `## Decision`, `## Consequences` and `## Check` (or their MADR and Turkish
 * names) go to their part. Text under no known heading is kept, never dropped:
 * with no known heading at all it is the decision; otherwise it joins the
 * context.
 */
export function parseDraftBody(
  text: string,
): Pick<AdrDraft, "context" | "decision" | "consequences" | "check"> {
  const trimmed = text.trim();
  const sections = adrSections(trimmed);
  const parts = {
    context: sectionOf(sections, "context"),
    decision: sectionOf(sections, "decision"),
    consequences: sectionOf(sections, "consequences"),
    check: sectionOf(sections, "check"),
  };
  const known = new Set(Object.values(ADR_SECTION_NAMES).flat());
  const preamble = trimmed.split(/^##\s/m)[0]?.trim() ?? "";
  const stray = [...sections]
    .filter(([name]) => !known.has(name))
    .map(([name, body]) => `### ${name}\n\n${body}`.trim());
  const extra = [preamble, ...stray].filter((part) => part !== "").join("\n\n");
  if (Object.values(parts).every((part) => part === undefined)) {
    return { context: "", decision: extra, consequences: "", check: "" };
  }
  return {
    context: [parts.context ?? "", extra].filter((part) => part !== "").join("\n\n"),
    decision: parts.decision ?? "",
    consequences: parts.consequences ?? "",
    check: parts.check ?? "",
  };
}

function section(heading: string, body: string): string {
  return body === "" ? `## ${heading}\n` : `## ${heading}\n\n${body}\n`;
}

function backticked(globs: readonly string[]): string {
  return globs.map((glob) => `\`${glob}\``).join(", ");
}

function yamlList(items: readonly string[]): string {
  return `[${items.map((item) => JSON.stringify(item)).join(", ")}]`;
}

/**
 * An ADR's text in `format`, always `proposed`. `number` is the zero-padded
 * number the file name starts with; `date` is `YYYY-MM-DD`.
 */
export function renderAdr(
  format: AdrFormat,
  number: string,
  draft: AdrDraft,
  date: string,
): string {
  const title = draft.title.replace(/\s+/g, " ").trim();
  const heads = ADR_LAYOUTS[format];
  const body = [
    section(heads.context, draft.context.trim()),
    section(heads.decision, draft.decision.trim()),
    section(heads.consequences, draft.consequences.trim()),
    ...(draft.check.trim() === "" ? [] : [section(heads.check, draft.check.trim())]),
  ].join("\n");
  if (format === "madr") {
    const front = [
      "---",
      "status: proposed",
      `date: ${date}`,
      ...(draft.scope.length === 0 ? [] : [`scope: ${yamlList(draft.scope)}`]),
      ...(draft.supersedes.length === 0 ? [] : [`supersedes: ${yamlList(draft.supersedes)}`]),
      "---",
    ];
    return `${front.join("\n")}\n\n# ${title}\n\n${body}`;
  }
  if (format === "nygard") {
    const meta = [
      `Date: ${date}`,
      ...(draft.scope.length === 0 ? [] : [`Scope: ${backticked(draft.scope)}`]),
      ...(draft.supersedes.length === 0 ? [] : [`Supersedes: ${draft.supersedes.join(", ")}`]),
    ];
    return `# ${Number(number)}. ${title}\n\n${meta.join("\n")}\n\n## Status\n\nProposed\n\n${body}`;
  }
  const lines = [
    `# ${number} ${title}`,
    "- Status: proposed",
    ...(draft.scope.length === 0 ? [] : [`- Scope: ${backticked(draft.scope)}`]),
    ...(draft.supersedes.length === 0 ? [] : [`- Supersedes: ${draft.supersedes.join(", ")}`]),
  ];
  return `${lines.join("\n")}\n\n${body}`;
}

/**
 * The format and its rules as plain text: what `cogit adr format` prints, so
 * a skill or an agent reads the rules instead of carrying its own copy.
 */
export function adrFormatText(): string {
  const heads = ADR_LAYOUTS["start-project"];
  return [
    "ADR format: one file per decision, docs/adr/NNNN-short-name.md",
    "(cogit adr new picks the number and the directory).",
    "",
    "  # 0003 Only the repository layer reaches the database",
    "  - Status: proposed            (proposed | accepted | superseded)",
    "  - Scope: `src/db/**`, `src/**/repo.ts`",
    "  - Supersedes: 0001            (only when it replaces another ADR)",
    `  ## ${heads.context}`,
    `  ## ${heads.decision}`,
    `  ## ${heads.consequences}`,
    `  ## ${heads.check}                      (optional)`,
    "  ```sh",
    "  ! grep -rn \"from 'pg'\" src --include=*.ts | grep -v src/db/",
    "  ```",
    "",
    '- Title: the number and the decision itself, one line ("Y", not "Y instead of X").',
    "- Status: a new ADR is always proposed. A person moves it to accepted; cogit never does.",
    "  The ADR it replaces becomes superseded.",
    "- Scope: the files the decision binds, as globs separated by commas. An ADR without",
    "  scope is context only, bound to no file.",
    `- ${heads.context}: why it was needed, 1-3 sentences. ${heads.decision}: what was chosen and`,
    `  over what; present tense, short. ${heads.consequences}: its cost and what it makes harder.`,
    `- ${heads.check} (optional): a mechanical test of the decision, sh run at the repository's`,
    "  top; exit 0 means the code keeps to it. Write one only when the decision really can be",
    "  checked mechanically. cogit never runs it.",
    "- Every section is optional to read (no Status means proposed); `cogit adr lint` asks for",
    `  a title, a Status and a non-empty ${heads.decision}.`,
    "- Turkish field and section names (Durum, Kapsam, Yerine; Bağlam, Karar, Sonuçlar,",
    "  Kontrol) are read too. A repository whose ADRs are MADR (YAML front matter) or",
    "  Nygard (a ## Status section) gets new ADRs in that format.",
    "",
    "Write one: pipe the sections into",
    '  cogit adr new "<title>" --scope "<glob>,<glob>" <<\'EOF\'',
    `  ## ${heads.context}`,
    "  ...",
    `  ## ${heads.decision}`,
    "  ...",
    `  ## ${heads.consequences}`,
    "  ...",
    "  EOF",
  ].join("\n");
}

/** A file name part from a title: lower-case ASCII words joined by `-`, at most 50 characters. */
export function adrSlug(title: string): string {
  const ascii = title
    .replace(/ı/g, "i")
    .replace(/İ/g, "I")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const cut = ascii.length <= 50 ? ascii : ascii.slice(0, 50).replace(/-[^-]*$/, "");
  return cut === "" ? "decision" : cut;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where a new ADR goes: the first of {@link ADR_DIRS} that holds ADRs, else the
 * first that exists, else `docs/adr`.
 */
export async function adrDirFor(gitRoot: string, adrs: readonly Adr[]): Promise<string> {
  for (const dir of ADR_DIRS) if (adrs.some((adr) => adr.file.startsWith(`${dir}/`))) return dir;
  for (const dir of ADR_DIRS) if (await isDirectory(join(gitRoot, dir))) return dir;
  return "docs/adr";
}

/**
 * The format the directory's ADRs are in: the one most of them use, the newest
 * file deciding a tie; start-project's when there are none.
 */
export function formatFor(adrs: readonly Adr[]): AdrFormat {
  if (adrs.length === 0) return "start-project";
  const counts = new Map<AdrFormat, number>();
  for (const adr of adrs) counts.set(adr.format, (counts.get(adr.format) ?? 0) + 1);
  const most = Math.max(...counts.values());
  const newestFirst = [...adrs].sort(
    (a, b) => Number(b.id) - Number(a.id) || b.file.localeCompare(a.file),
  );
  // Some ADR has the largest count, so the search always finds one.
  return (newestFirst.find((adr) => counts.get(adr.format) === most) as Adr).format;
}

/** The numbers in use in `dir` (which exists), from its file names. */
async function numbersIn(gitRoot: string, dir: string): Promise<Map<number, string[]>> {
  const numbers = new Map<number, string[]>();
  for (const name of await readdir(join(gitRoot, dir))) {
    if (!isAdrPath(`${dir}/${name}`)) continue;
    const n = Number(/^(\d+)/.exec(name)?.[1]);
    numbers.set(n, [...(numbers.get(n) ?? []), name]);
  }
  return numbers;
}

export interface WrittenAdr {
  /** Repository-relative, with `/`. */
  file: string;
  number: string;
  format: AdrFormat;
}

/**
 * Writes `draft` as the next ADR, `proposed`, and returns where. The number is
 * the largest in use plus one. There is no lock file: the file is created
 * exclusively, and once written the directory is read again. If another file
 * took the same number, the one that sees the other yields (removes its file
 * and tries the next number). A writer that lists before the other has written
 * cannot see it, and the other one, listing later, sees both and yields, so two
 * calls never keep the same number. Writers that saw each other wait a random
 * moment before the next try, so they do not keep meeting.
 */
export async function writeAdr(
  gitRoot: string,
  draft: AdrDraft,
  date: string,
  warn?: (line: string) => void,
): Promise<WrittenAdr> {
  const all = await loadAdrs(gitRoot, warn);
  const dir = await adrDirFor(gitRoot, all);
  const format = formatFor(all.filter((adr) => adr.file.startsWith(`${dir}/`)));
  await mkdir(join(gitRoot, dir), { recursive: true });
  const slug = adrSlug(draft.title);
  let floor = 0;
  for (let attempt = 0; attempt < 50; attempt++) {
    const used = await numbersIn(gitRoot, dir);
    const n = Math.max(floor, ...used.keys(), 0) + 1;
    const number = String(n).padStart(4, "0");
    const name = `${number}-${slug}.md`;
    const path = join(gitRoot, dir, name);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(path, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        floor = n;
        continue;
      }
      throw err;
    }
    try {
      await handle.writeFile(renderAdr(format, number, draft, date));
    } finally {
      await handle.close();
    }
    const others = ((await numbersIn(gitRoot, dir)).get(n) ?? []).filter((other) => other !== name);
    if (others.length === 0) return { file: `${dir}/${name}`, number, format };
    await unlink(path);
    floor = n;
    // Writers that saw each other all yield; a random pause keeps them from meeting again.
    await new Promise((done) => setTimeout(done, Math.floor(Math.random() * 25)));
  }
  throw new Error(`could not find a free ADR number in ${dir}`);
}

export interface AdrLint {
  errors: string[];
  warnings: string[];
  adr: Adr;
}

/**
 * Checks an ADR's form, never running its `## Check`: a title, a status from
 * the known words, a non-empty decision, a `NNNN-name.md` file name whose
 * number no other ADR uses, and a ```sh block under a Check heading. A scope
 * glob that matches none of `tracked` (the repository's files) is a warning:
 * the decision may be about files still to come.
 */
export function lintAdr(
  text: string,
  file: string,
  others: readonly Adr[],
  tracked: readonly string[],
): AdrLint {
  const errors: string[] = [];
  const warnings: string[] = [];
  const adr = parseAdr(text, file);
  const name = basename(file);
  const numbered = /^(\d+)-[^/]+\.md$/i.exec(name);
  if (numbered === null) errors.push(`file name is not NNNN-short-name.md: ${name}`);
  if (rawTitle(text) === undefined) errors.push("no title (`# NNNN Decision`)");
  const status = rawStatus(text);
  const word = (status ?? "")
    .replace(/[`*_"']/g, "")
    .trim()
    .toLowerCase()
    .split(/\s+/)[0];
  if (status === undefined || word === "") errors.push("no status (`- Status: proposed`)");
  else if (!STATUS_WORDS.includes(word as string))
    errors.push(`unknown status: ${word} (proposed | accepted | superseded)`);
  const sections = adrSections(frontMatter(text)?.body ?? text);
  const decision = sectionOf(sections, "decision");
  if (decision === undefined || decision === "")
    errors.push(
      `no decision: the \`## ${ADR_LAYOUTS[adr.format].decision}\` section is missing or empty`,
    );
  const check = sectionOf(sections, "check");
  if (check !== undefined && !/```(?:sh|bash)?\s*\n[\s\S]*?```/.test(check))
    errors.push("a `## Check` section without a ```sh block");
  if (numbered !== null) {
    const same = others
      .filter((other) => other.file !== file && Number(other.id) === Number(numbered[1]))
      .map((other) => other.file);
    if (same.length > 0) errors.push(`number ${numbered[1]} is taken by ${same.join(", ")}`);
  }
  for (const glob of adr.scope) {
    const pattern = globToRegExp(glob);
    if (!tracked.some((path) => pattern.test(path)))
      warnings.push(`scope ${glob} matches no file in the repository`);
  }
  return { errors, warnings, adr };
}
