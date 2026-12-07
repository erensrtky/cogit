import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { globToRegExp } from "./adr.js";

const exec = promisify(execFile);

/**
 * The repository's rules: one line each in a rules file (`docs/rules.md` by
 * default), `- R12: An end time cannot come before the start. (ADR-0004)`, the
 * parenthesis naming an optional source. There is no status field: a rule that
 * is merged is accepted. Code says which rules it keeps with a tag anywhere in
 * a file, `@rule R12` (several: `@rule R12 R13`); cogit does not know comment
 * syntax, it searches the text, and a tag covers the whole file. A rule tagged
 * in a test file counts as tested; whether that test passes is not cogit's to
 * say. Everything is read from the repository when asked, nothing is recorded.
 */

/** Where the rules are and what they look like; `rules` in the config. */
export interface RulesSettings {
  /** Repository-relative path of the rules file. */
  path: string;
  /** A rule id as a regular expression source, without anchors (`R\d+`). */
  idPattern: string;
  /** Repository-relative globs of test files. */
  testGlobs: string[];
}

export const DEFAULT_RULES: RulesSettings = {
  path: "docs/rules.md",
  idPattern: "R\\d+",
  testGlobs: ["**/*.test.*", "**/*_test.*", "**/*.spec.*", "tests/**", "test/**", "spec/**"],
};

export interface Rule {
  id: string;
  text: string;
  /** What the rule comes from: an ADR, a spec item or a task id. */
  source?: string;
  /** 1-based line in the rules file. */
  line: number;
}

export interface RuleLineProblem {
  line: number;
  message: string;
}

export interface ParsedRules {
  rules: Rule[];
  /** List items that start with a rule id but are not `- ID: text`. */
  problems: RuleLineProblem[];
}

/** One `@rule` tag line: the file it covers and the ids it names. */
export interface RuleTag {
  /** Repository-relative, with `/`. */
  file: string;
  line: number;
  ids: string[];
}

/** An id that does not run on into a longer one: `R1` is not `R12`. */
function idSource(idPattern: string): string {
  return `(?:${idPattern})(?![\\w-])`;
}

/** The rules of a rules file's text. Never throws: a line that is not a rule is skipped or reported. */
export function parseRules(text: string, idPattern: string = DEFAULT_RULES.idPattern): ParsedRules {
  const id = idSource(idPattern);
  const rule = new RegExp(`^(${id})\\s*:\\s*(.*)$`);
  const startsWithId = new RegExp(`^${id}`);
  const rules: Rule[] = [];
  const problems: RuleLineProblem[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const item = /^\s*[-*+]\s+(.*)$/.exec(lines[i] as string);
    if (item === null) continue;
    // `**R12**: text` and `**R12:** text` read like `R12: text`.
    const rest = (item[1] as string).trim().replace(/^\*\*([^*]+?)(:?)\*\*/, "$1$2");
    const match = rule.exec(rest);
    if (match === null) {
      if (startsWithId.test(rest))
        problems.push({ line: i + 1, message: "not a rule line: write `- ID: text`" });
      continue;
    }
    const ruleId = match[1] as string;
    let body = (match[2] as string).trim();
    if (body === "") {
      problems.push({ line: i + 1, message: `${ruleId} has no text` });
      continue;
    }
    let source: string | undefined;
    const paren = /\s*\(([^()]+)\)\s*$/.exec(body);
    if (paren !== null && body.slice(0, paren.index).trim() !== "") {
      source = (paren[1] as string).trim();
      body = body.slice(0, paren.index).trim();
    }
    rules.push({
      id: ruleId,
      text: body,
      ...(source === undefined ? {} : { source }),
      line: i + 1,
    });
  }
  return { rules, problems };
}

/** The ids the `@rule` tags of one line name, in order, without repeats. */
export function tagIdsInLine(text: string, idPattern: string = DEFAULT_RULES.idPattern): string[] {
  const next = new RegExp(`^[ \\t]*,?[ \\t]*(${idSource(idPattern)})`);
  const ids: string[] = [];
  const tag = /@rule(?=[ \t])/g;
  for (let found = tag.exec(text); found !== null; found = tag.exec(text)) {
    let rest = text.slice(found.index + found[0].length);
    for (let match = next.exec(rest); match !== null; match = next.exec(rest)) {
      const ruleId = match[1] as string;
      if (!ids.includes(ruleId)) ids.push(ruleId);
      rest = rest.slice(match[0].length);
    }
  }
  return ids;
}

/**
 * `git grep -n -z` output as tags: `path\0line\0text` per line, the path
 * prefixed with `<rev>:` when a revision was searched. The rules file itself is
 * left out: it defines rules, it does not keep them.
 */
export function parseTagGrep(
  stdout: string,
  settings: Pick<RulesSettings, "idPattern" | "path">,
  rev?: string,
): RuleTag[] {
  const tags: RuleTag[] = [];
  for (const row of stdout.split("\n")) {
    const [rawPath, rawLine, ...rest] = row.split("\0");
    if (rawPath === undefined || rawLine === undefined || rest.length === 0) continue;
    const file =
      rev !== undefined && rawPath.startsWith(`${rev}:`) ? rawPath.slice(rev.length + 1) : rawPath;
    if (file === settings.path) continue;
    const ids = tagIdsInLine(rest.join("\0"), settings.idPattern);
    if (ids.length > 0) tags.push({ file, line: Number(rawLine), ids });
  }
  return tags;
}

/**
 * Every `@rule` tag in the repository: at `rev` when given, else in the
 * working tree, edits not yet committed and untracked files included (an agent
 * checks before it commits). No tag, or no git, is no tags.
 */
export async function readRuleTags(
  gitRoot: string,
  settings: RulesSettings,
  env: NodeJS.ProcessEnv,
  rev?: string,
): Promise<RuleTag[]> {
  const full = [
    ...["-C", gitRoot, "grep", "-I", "-n", "-z", "-F"],
    ...(rev === undefined ? ["--untracked"] : []),
    ...["-e", "@rule"],
    ...(rev === undefined ? [] : [rev]),
  ];
  try {
    const { stdout } = await exec("git", full, { env, maxBuffer: 64 * 1024 * 1024 });
    return parseTagGrep(String(stdout), settings, rev);
  } catch {
    // Exit code 1 is "nothing found"; anything else leaves the tags out too.
    return [];
  }
}

/** The rules file's text at `rev`, or in the working tree; undefined when there is none. */
export async function readRulesText(
  gitRoot: string,
  settings: RulesSettings,
  env: NodeJS.ProcessEnv,
  rev?: string,
): Promise<string | undefined> {
  try {
    if (rev === undefined) return await readFile(join(gitRoot, settings.path), "utf8");
    const { stdout } = await exec("git", ["-C", gitRoot, "show", `${rev}:${settings.path}`], {
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
    return String(stdout);
  } catch {
    return undefined;
  }
}

/** Whether `path` is a test file by the configured globs. */
export function isTestFile(path: string, testGlobs: readonly string[]): boolean {
  return testGlobs.some((glob) => glob.trim() !== "" && globToRegExp(glob).test(path));
}

/** A rule with the files that tag it; what `cogit rules --json` lists. */
export interface RuleReport {
  id: string;
  text: string;
  source?: string;
  line: number;
  /** Every file that tags the rule, tests included, sorted. */
  files: string[];
  /** The test files among them. */
  testFiles: string[];
  tags: number;
  tests: number;
  tested: boolean;
}

/** Each rule with the files that tag it. A repeated id keeps its first line. */
export function reportRules(
  rules: readonly Rule[],
  tags: readonly RuleTag[],
  testGlobs: readonly string[],
): RuleReport[] {
  const filesOf = new Map<string, Set<string>>();
  for (const tag of tags)
    for (const id of tag.ids) filesOf.set(id, (filesOf.get(id) ?? new Set()).add(tag.file));
  const seen = new Set<string>();
  const out: RuleReport[] = [];
  for (const rule of rules) {
    if (seen.has(rule.id)) continue;
    seen.add(rule.id);
    const files = [...(filesOf.get(rule.id) ?? [])].sort();
    const testFiles = files.filter((file) => isTestFile(file, testGlobs));
    out.push({
      ...rule,
      files,
      testFiles,
      tags: files.length,
      tests: testFiles.length,
      tested: testFiles.length > 0,
    });
  }
  return out;
}

export interface RuleProblem {
  kind: "duplicate" | "unknown-tag" | "bad-line";
  /** Repository-relative file the problem is in. */
  file: string;
  line: number;
  id?: string;
  message: string;
}

/**
 * What `cogit rules --check` reports: an id used twice, a tag naming a rule
 * the file does not have, and list items that start with an id but are not
 * rules.
 */
export function checkRules(
  parsed: ParsedRules,
  tags: readonly RuleTag[],
  rulesPath: string,
): RuleProblem[] {
  const problems: RuleProblem[] = [];
  const firstLine = new Map<string, number>();
  for (const rule of parsed.rules) {
    const first = firstLine.get(rule.id);
    if (first === undefined) firstLine.set(rule.id, rule.line);
    else
      problems.push({
        kind: "duplicate",
        file: rulesPath,
        line: rule.line,
        id: rule.id,
        message: `${rule.id} is defined twice (first on line ${first})`,
      });
  }
  for (const problem of parsed.problems)
    problems.push({
      kind: "bad-line",
      file: rulesPath,
      line: problem.line,
      message: problem.message,
    });
  for (const tag of tags)
    for (const id of tag.ids)
      if (!firstLine.has(id))
        problems.push({
          kind: "unknown-tag",
          file: tag.file,
          line: tag.line,
          id,
          message: `@rule ${id}: no such rule in ${rulesPath}`,
        });
  return problems;
}

/** The rules a file's own text tags, by the order they appear. */
export function ruleIdsInText(text: string, idPattern: string): string[] {
  const ids: string[] = [];
  for (const line of text.split(/\r?\n/))
    for (const id of tagIdsInLine(line, idPattern)) if (!ids.includes(id)) ids.push(id);
  return ids;
}

/** One line for a rule: `R12 Text (source)`. */
export function ruleLine(rule: Pick<Rule, "id" | "text" | "source">): string {
  const text = rule.text.replace(/\s+/g, " ").trim();
  return `${rule.id} ${text}${rule.source === undefined ? "" : ` (${rule.source})`}`;
}
