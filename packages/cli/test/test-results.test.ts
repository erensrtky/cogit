import { execFile } from "node:child_process";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { buildAttention, prRules } from "../src/attention.js";
import { collectRules, rules as rulesCommand } from "../src/commands/rules.js";
import { createProgram } from "../src/program.js";
import { DEFAULT_RULES, parseRules, ruleIdsIn } from "../src/rules.js";
import { Config } from "../src/schema/config.js";
import {
  headCommitTime,
  parseJUnit,
  readTestResults,
  ruleTestStatuses,
} from "../src/test-results.js";
import { ruleState } from "../src/view/rule-state.js";
import { envFor, fakeIo, tempDir } from "./helpers.js";

const run = promisify(execFile);
// Built, not written out, so this file never tags a rule of the repository it lives in.
const TAG = `@${"rule"}`;

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <!-- <testcase name="R9 in a comment"/> -->
  <testsuite name="time" tests="4">
    <testcase classname="src/time.test.ts" name="R1 ends after it starts &amp; more" time="0.1"/>
    <testcase classname="src/money.test.ts" name="keeps cents" file="./src/money.test.ts">
      <failure message="expected 1 &gt; 2">AssertionError</failure>
    </testcase>
    <testcase classname='x' name='R3 later'><skipped/></testcase>
    <testcase name="R12 is not R1"></testcase>
  </testsuite>
</testsuites>`;

describe("parseJUnit", () => {
  it("reads each case's name, class, file and outcome", () => {
    expect(parseJUnit(JUNIT)).toEqual([
      {
        name: "R1 ends after it starts & more",
        classname: "src/time.test.ts",
        outcome: "passed",
      },
      {
        name: "keeps cents",
        classname: "src/money.test.ts",
        file: "./src/money.test.ts",
        outcome: "failed",
      },
      { name: "R3 later", classname: "x", outcome: "skipped" },
      { name: "R12 is not R1", outcome: "passed" },
    ]);
  });

  it("never throws on a text that is not JUnit", () => {
    expect(parseJUnit("not xml at all")).toEqual([]);
    expect(parseJUnit('<testcase name="R1 cut off"><error/>')).toEqual([
      { name: "R1 cut off", outcome: "failed" },
    ]);
    expect(parseJUnit("<testcase>")).toEqual([]);
  });
});

describe("ruleIdsIn and ruleTestStatuses", () => {
  it("finds ids only as whole words", () => {
    expect(ruleIdsIn("R1, R12 and XR3, R1-a, R4")).toEqual(["R1", "R12", "R4"]);
  });

  it("ties cases to rules by id in the name or by a tagged test file", () => {
    const statuses = ruleTestStatuses(
      parseJUnit(JUNIT),
      [
        { file: "src/money.test.ts", line: 1, ids: ["R2"] },
        // Not a test file: its tag does not tie a case to R5.
        { file: "src/money.ts", line: 1, ids: ["R5"] },
        { file: "packages/cli/src/time.test.ts", line: 3, ids: ["R6"] },
      ],
      DEFAULT_RULES,
    );
    expect(Object.fromEntries(statuses)).toEqual({
      R1: "passing",
      R2: "failing",
      R6: "passing",
      R12: "passing",
    });
  });

  it("lets one failing case outweigh passing ones, and reads absolute paths", () => {
    const statuses = ruleTestStatuses(
      [
        { name: "R1 first", outcome: "failed" },
        { name: "R1 second", outcome: "passed" },
        { name: "anything", file: "/repo/test/a.test.ts", outcome: "passed" },
      ],
      [{ file: "test/a.test.ts", line: 1, ids: ["R2"] }],
      DEFAULT_RULES,
      "/repo",
    );
    expect(Object.fromEntries(statuses)).toEqual({ R1: "failing", R2: "passing" });
  });
});

describe("the band and the rule state with test results", () => {
  const head = parseRules("- R1: one\n- R2: two\n- R3: three\n").rules;
  const headTags = [
    { file: "src/a.test.ts", line: 1, ids: ["R1", "R2"] },
    { file: "src/a.ts", line: 1, ids: ["R3"] },
  ];

  it("says a failing test before a missing one, and a passing test is not missing", () => {
    const rules = prRules({
      base: [],
      head,
      headTags,
      changedFiles: ["src/a.ts"],
      testGlobs: DEFAULT_RULES.testGlobs,
      testStatuses: new Map([
        ["R1", "failing"],
        ["R3", "passing"],
      ]),
    });
    expect(rules.map((rule) => [rule.id, rule.testStatus, ruleState(rule)])).toEqual([
      ["R1", "failing", "added · test failing"],
      ["R2", "none", "added · tested"],
      ["R3", "passing", "added · test passes"],
    ]);
    const band = buildAttention({
      rules,
      adrs: [],
      dependencies: [],
      migrations: [],
      unlinked: [],
    });
    expect(band.filter((item) => !item.kind.startsWith("rule-added"))).toEqual([
      { kind: "rule-test-failing", text: "R1's test is failing", anchor: "rule-R1" },
    ]);
  });

  it("says stale results instead of reading them", () => {
    const rules = prRules({
      base: head,
      head,
      headTags,
      changedFiles: ["src/a.ts"],
      testGlobs: DEFAULT_RULES.testGlobs,
    });
    expect(rules[0]?.testStatus).toBeUndefined();
    expect(
      buildAttention({
        rules,
        adrs: [],
        dependencies: [],
        migrations: [],
        unlinked: [],
        testResultsStale: true,
      }),
    ).toEqual([
      {
        kind: "test-results-stale",
        text: "test results are older than the head",
        anchor: "layer-rules",
      },
      { kind: "rule-untested", text: "R3 has no test", anchor: "rule-R3" },
    ]);
  });
});

describe("test results in cogit rules", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  const write = async (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
  };
  const settings = { ...DEFAULT_RULES, testResults: ["reports/junit.xml", "reports/none.xml"] };
  const commitAt = async (date: string) => {
    await run("git", ["-C", root, "add", "-A"], { env });
    await run("git", ["-C", root, "commit", "-q", "-m", "init"], {
      env: { ...env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
    });
  };

  beforeEach(async () => {
    const dir = await tempDir();
    root = join(dir, "repo");
    await mkdir(root);
    env = {
      ...envFor(dir),
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };
    await run("git", ["-C", root, "init", "-q"], { env });
    await write({
      "docs/rules.md": "- R1: one\n- R2: two\n- R3: three\n",
      "src/a.test.ts": `// ${TAG} R1 R2\n`,
    });
  });

  it("defaults to no result files", () => {
    expect(Config.parse({ schema: 1 }).rules.testResults).toEqual([]);
  });

  it("reads nothing when no result file exists", async () => {
    await commitAt("2001-01-01T00:00:00Z");
    expect(await readTestResults(root, settings.testResults, undefined)).toBeUndefined();
    const list = await collectRules(root, settings, env);
    expect(list.testResults).toBeUndefined();
    expect(list.rules.map((rule) => rule.testStatus)).toEqual([undefined, undefined, undefined]);
  });

  it("gives each rule its status from results newer than the head", async () => {
    await commitAt("2001-01-01T00:00:00Z");
    await write({
      "reports/junit.xml":
        '<testsuite><testcase name="R1 holds"><failure/></testcase>' +
        '<testcase name="other" classname="src/a.test.ts"/></testsuite>',
    });
    const list = await collectRules(root, settings, env);
    expect(list.testResults).toEqual({ paths: ["reports/junit.xml"], stale: false });
    expect(list.rules.map((rule) => [rule.id, rule.tested, rule.testStatus])).toEqual([
      ["R1", true, "failing"],
      ["R2", true, "passing"],
      ["R3", false, "none"],
    ]);
    await createProgram(() => fakeIo(env)).parseAsync(
      ["config", "set", "rules", JSON.stringify({ testResults: settings.testResults })],
      { from: "user" },
    );
    const io = fakeIo(env);
    await rulesCommand({ dir: root, io });
    expect(io.lines).toEqual([
      "R1 one",
      "  1 file · tested in 1 file · test failing",
      "R2 two",
      "  1 file · tested in 1 file · test passes",
      "R3 three",
      "  0 files · no tag",
    ]);
  });

  it("does not read results older than the head", async () => {
    await write({ "reports/junit.xml": '<testcase name="R1"><failure/></testcase>' });
    await utimes(join(root, "reports/junit.xml"), new Date("2000-01-01"), new Date("2000-01-01"));
    await commitAt("2010-01-01T00:00:00Z");
    expect(await headCommitTime(root, "HEAD", env)).toBe(Date.parse("2010-01-01T00:00:00Z"));
    const list = await collectRules(root, settings, env);
    expect(list.testResults).toEqual({ paths: ["reports/junit.xml"], stale: true });
    expect(list.rules.map((rule) => rule.testStatus)).toEqual([undefined, undefined, undefined]);
    await createProgram(() => fakeIo(env)).parseAsync(
      ["config", "set", "rules", JSON.stringify({ testResults: settings.testResults })],
      { from: "user" },
    );
    const io = fakeIo(env);
    await rulesCommand({ dir: root, io });
    expect(io.lines[0]).toBe("Test results are older than the head; not read: reports/junit.xml");
  });

  it("has no head time without a commit", async () => {
    expect(await headCommitTime(root, "HEAD", env)).toBeUndefined();
  });
});
