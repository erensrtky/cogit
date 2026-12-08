import { resolve } from "node:path";
import { findGitRoot } from "../git.js";
import { CliError, type Io } from "../io.js";
import {
  checkRules,
  parseRules,
  type RuleProblem,
  type RuleReport,
  type RulesSettings,
  readRulesText,
  readRuleTags,
  reportRules,
  type WrittenRule,
  writeRule,
} from "../rules.js";
import { loadConfig } from "../store/stores.js";
import { headCommitTime, readTestResults, ruleTestStatuses } from "../test-results.js";

/**
 * `cogit rules`: the repository's rules with the files that tag each one and
 * whether a test does. Read from the working tree, edits not yet committed
 * included, since an agent checks before it commits. `--check` reports an id
 * used twice and a tag naming no rule, and exits 1 when there is one. `rules
 * add` appends one rule with the next number and prints the file it wrote.
 */

/** The `--json` shape; `version` changes only when a field is removed or changes meaning. */
export interface RulesList {
  version: 1;
  /** The rules file, repository-relative. */
  path: string;
  /** False when the rules file does not exist; `rules` is then empty. */
  found: boolean;
  rules: RuleReport[];
  problems: RuleProblem[];
  /**
   * The test result files read (`rules.testResults`), and whether they are
   * older than the head commit; when they are, no rule has a `testStatus`.
   * Absent when none is set or none exists.
   */
  testResults?: { paths: string[]; stale: boolean };
}

export interface RulesOptions {
  dir: string;
  io: Io;
  json?: boolean;
  check?: boolean;
}

/** The settings from the config; a config that cannot be read gives the defaults. */
export async function rulesSettings(env: NodeJS.ProcessEnv): Promise<RulesSettings> {
  return (await loadConfig(env)).rules;
}

export interface RulesAddOptions {
  dir: string;
  io: Io;
  text: string;
  /** The ADR, spec item or task the rule comes from. */
  source?: string | undefined;
}

/**
 * `cogit rules add "<text>" [--source]`: appends the rule with the next number
 * and prints the file it wrote. It writes only the file; the commit is the
 * user's, as with `adr new`.
 */
export async function rulesAdd(opts: RulesAddOptions): Promise<WrittenRule> {
  const gitRoot = await findGitRoot(resolve(opts.dir));
  if (gitRoot === undefined) throw new CliError("not in a git repository");
  const settings = await rulesSettings(opts.io.env);
  try {
    const written = await writeRule(gitRoot, opts.text, opts.source, settings);
    opts.io.out(written.file);
    return written;
  } catch (err) {
    throw new CliError((err as Error).message);
  }
}

/** The rules of the working tree at `gitRoot`, with their tags and problems. */
export async function collectRules(
  gitRoot: string,
  settings: RulesSettings,
  env: NodeJS.ProcessEnv,
): Promise<RulesList> {
  const text = await readRulesText(gitRoot, settings, env);
  if (text === undefined)
    return { version: 1, path: settings.path, found: false, rules: [], problems: [] };
  const parsed = parseRules(text, settings.idPattern);
  const tags = await readRuleTags(gitRoot, settings, env);
  const results =
    settings.testResults.length === 0
      ? undefined
      : await readTestResults(
          gitRoot,
          settings.testResults,
          await headCommitTime(gitRoot, "HEAD", env),
        );
  const statuses =
    results === undefined || results.stale
      ? undefined
      : ruleTestStatuses(results.cases, tags, settings, gitRoot);
  return {
    version: 1,
    path: settings.path,
    found: true,
    rules: reportRules(parsed.rules, tags, settings.testGlobs, statuses),
    problems: checkRules(parsed, tags, settings.path),
    ...(results === undefined
      ? {}
      : { testResults: { paths: results.paths, stale: results.stale } }),
  };
}

/** `cogit rules [--json] [--check]`; returns the list so the caller can set the exit code. */
export async function rules(opts: RulesOptions): Promise<RulesList> {
  const gitRoot = await findGitRoot(resolve(opts.dir));
  if (gitRoot === undefined) throw new CliError("not in a git repository");
  const list = await collectRules(gitRoot, await rulesSettings(opts.io.env), opts.io.env);
  const { io } = opts;
  if (opts.json === true) {
    io.out(JSON.stringify(list, null, 2));
    return list;
  }
  if (!list.found) {
    io.out(`No rules file at ${list.path}.`);
    io.out("Write one rule per line, `- R1: text (source)`; tag code with `@rule R1`.");
    return list;
  }
  if (opts.check !== true) {
    if (list.rules.length === 0) io.out(`No rules in ${list.path}.`);
    if (list.testResults?.stale === true)
      io.out(
        `Test results are older than the head; not read: ${list.testResults.paths.join(", ")}`,
      );
    for (const rule of list.rules) {
      const source = rule.source === undefined ? "" : ` (${rule.source})`;
      const tested = rule.tested
        ? `tested in ${rule.tests} file${rule.tests === 1 ? "" : "s"}`
        : rule.tags === 0
          ? "no tag"
          : "no test";
      const state =
        rule.testStatus === "failing"
          ? `${tested} · test failing`
          : rule.testStatus === "passing"
            ? `${tested} · test passes`
            : tested;
      io.out(`${rule.id} ${rule.text}${source}`);
      io.out(`  ${rule.tags} file${rule.tags === 1 ? "" : "s"} · ${state}`);
    }
  }
  if (opts.check === true || list.problems.length > 0) {
    if (list.problems.length === 0) io.out(`${list.path}: no problems.`);
    else {
      if (opts.check !== true) io.out("");
      for (const problem of list.problems)
        io.out(`${problem.file}:${problem.line}: ${problem.message}`);
    }
  }
  return list;
}
