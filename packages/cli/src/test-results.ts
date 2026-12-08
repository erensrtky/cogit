import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { isTestFile, type RuleTag, ruleIdsIn } from "./rules.js";

const exec = promisify(execFile);

/**
 * The results the user's test tool wrote, as JUnit XML (vitest, jest, pytest,
 * PHPUnit and go test can all write it). cogit neither writes nor runs tests:
 * it reads the files `rules.testResults` names and ties each test case to the
 * rules it checks, by a rule id in the case's name or class, or by its file
 * being a test file that tags the rule with `@rule`. No paths, or no file, is
 * no results, and every rule reads as before.
 */

/** A rule's tests in the results: all pass, one fails, or none was found. */
export type RuleTestStatus = "passing" | "failing" | "none";

export interface TestCase {
  name: string;
  classname?: string;
  file?: string;
  outcome: "passed" | "failed" | "skipped";
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decode(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, ref: string) => {
    if (ref.startsWith("#x")) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
    if (ref.startsWith("#")) return String.fromCodePoint(Number(ref.slice(1)));
    return ENTITIES[ref] ?? whole;
  });
}

function attributes(source: string): Map<string, string> {
  const out = new Map<string, string>();
  const attr = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let found = attr.exec(source); found !== null; found = attr.exec(source))
    out.set(found[1] as string, decode(found[2] ?? found[3] ?? ""));
  return out;
}

/**
 * The test cases of a JUnit XML text: `testcase` with its `name`, `classname`
 * and `file`, failed when it has a `failure` or `error` child, skipped with a
 * `skipped` one. Never throws: a text that is not JUnit has no cases.
 */
export function parseJUnit(xml: string): TestCase[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, "");
  const cases: TestCase[] = [];
  const open = /<testcase\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  for (let found = open.exec(text); found !== null; found = open.exec(text)) {
    const raw = found[1] as string;
    const selfClosing = raw.trimEnd().endsWith("/");
    let body = "";
    if (!selfClosing) {
      const end = text.indexOf("</testcase>", open.lastIndex);
      const next = text.indexOf("<testcase", open.lastIndex);
      // An unclosed case runs to the next one; a broken file stays readable.
      const stop = end === -1 || (next !== -1 && next < end) ? next : end;
      body = text.slice(open.lastIndex, stop === -1 ? text.length : stop);
    }
    const attrs = attributes(selfClosing ? raw.trimEnd().slice(0, -1) : raw);
    const name = attrs.get("name");
    if (name === undefined) continue;
    const outcome = /<(?:failure|error)\b/.test(body)
      ? "failed"
      : /<skipped\b/.test(body)
        ? "skipped"
        : "passed";
    const classname = attrs.get("classname");
    const file = attrs.get("file");
    cases.push({
      name,
      ...(classname === undefined || classname === "" ? {} : { classname }),
      ...(file === undefined || file === "" ? {} : { file }),
      outcome,
    });
  }
  return cases;
}

/** A path from a result file as repository-relative with `/`, when it can be. */
function normalPath(path: string, gitRoot: string | undefined): string {
  let out = path.replace(/\\/g, "/");
  if (gitRoot !== undefined && isAbsolute(path)) {
    const rel = relative(gitRoot, path).replace(/\\/g, "/");
    if (!rel.startsWith("../")) out = rel;
  }
  return out.replace(/^\.\//, "");
}

/**
 * Each rule's status from the test cases: a case counts for a rule when its
 * name or class names the rule's id, or when its file (or a class that is a
 * path) is a test file tagging the rule. One failed case makes the rule
 * failing; a skipped case counts for nothing. A rule no case counts for is
 * left out, and reads as `none`. A test tool may write paths relative to its
 * own folder (`test/a.test.ts` for `packages/cli/test/a.test.ts`), so a path
 * also matches the end of a tagged file's path.
 */
export function ruleTestStatuses(
  cases: readonly TestCase[],
  tags: readonly RuleTag[],
  settings: { idPattern: string; testGlobs: readonly string[] },
  gitRoot?: string,
): Map<string, Exclude<RuleTestStatus, "none">> {
  const idsOfFile = new Map<string, Set<string>>();
  for (const tag of tags) {
    if (!isTestFile(tag.file, settings.testGlobs)) continue;
    const ids = idsOfFile.get(tag.file) ?? new Set<string>();
    for (const id of tag.ids) ids.add(id);
    idsOfFile.set(tag.file, ids);
  }
  const idsOfPath = (path: string): string[] => {
    const wanted = normalPath(path, gitRoot);
    if (wanted === "") return [];
    const out: string[] = [];
    for (const [file, ids] of idsOfFile)
      if (file === wanted || file.endsWith(`/${wanted}`)) out.push(...ids);
    return out;
  };
  const statuses = new Map<string, Exclude<RuleTestStatus, "none">>();
  for (const testCase of cases) {
    if (testCase.outcome === "skipped") continue;
    const ids = new Set<string>([
      ...ruleIdsIn(testCase.name, settings.idPattern),
      ...ruleIdsIn(testCase.classname ?? "", settings.idPattern),
      ...(testCase.file === undefined ? [] : idsOfPath(testCase.file)),
      ...(testCase.classname === undefined ? [] : idsOfPath(testCase.classname)),
    ]);
    for (const id of ids)
      if (testCase.outcome === "failed") statuses.set(id, "failing");
      else if (statuses.get(id) !== "failing") statuses.set(id, "passing");
  }
  return statuses;
}

/** The result files read: their paths, their cases, and whether they predate the head. */
export interface TestResults {
  /** The configured paths that exist, repository-relative as given. */
  paths: string[];
  cases: TestCase[];
  /**
   * A file is older than the head commit: the results were not run on this
   * code, so no rule's status is read from them.
   */
  stale: boolean;
}

/** The head's committer time in milliseconds, or undefined without a commit. */
export async function headCommitTime(
  gitRoot: string,
  head: string,
  env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
  try {
    const { stdout } = await exec("git", ["-C", gitRoot, "log", "-1", "--format=%ct", head], {
      env,
    });
    const seconds = Number(String(stdout).trim());
    return Number.isFinite(seconds) && String(stdout).trim() !== "" ? seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The result files at `paths`, relative to the repository root. Undefined when
 * no path is set or none of the files exists. A file older than `headTime`
 * makes the results stale. (In CI a fresh checkout makes every file new, so
 * the check only helps locally.)
 */
export async function readTestResults(
  gitRoot: string,
  paths: readonly string[],
  headTime: number | undefined,
): Promise<TestResults | undefined> {
  const found: string[] = [];
  const cases: TestCase[] = [];
  let stale = false;
  for (const path of paths) {
    const full = isAbsolute(path) ? path : join(gitRoot, path);
    let text: string;
    let mtime: number;
    try {
      mtime = (await stat(full)).mtimeMs;
      text = await readFile(full, "utf8");
    } catch {
      continue;
    }
    found.push(path);
    // Commit times have whole seconds; a file written within that second is not older.
    if (headTime !== undefined && Math.floor(mtime / 1000) * 1000 < headTime) stale = true;
    cases.push(...parseJUnit(text));
  }
  if (found.length === 0) return undefined;
  return { paths: found, cases, stale };
}
