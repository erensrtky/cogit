import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { collectRules, type RulesList, rulesAdd } from "../src/commands/rules.js";
import { createProgram } from "../src/program.js";
import {
  checkRules,
  DEFAULT_RULES,
  isTestFile,
  parseRules,
  parseTagGrep,
  readRuleTags,
  reportRules,
  tagIdsInLine,
  writeRule,
} from "../src/rules.js";
import { Config } from "../src/schema/config.js";
import { envFor, fakeIo, noGitDir, tempDir } from "./helpers.js";

const run = promisify(execFile);
// Built, not written out, so this file never tags a rule of the repository it lives in.
const TAG = `@${"rule"}`;

describe("parseRules", () => {
  it("reads `- ID: text (source)` lines and skips everything else", () => {
    const parsed = parseRules(
      [
        "# Rules",
        "",
        "Prose that mentions R1 is not a rule.",
        "- R12: An end time cannot come before the start. (ADR-0004)",
        "* R13: Prices are stored in cents",
        "- **R14**: Bold ids read too (SPEC-2.1)",
        "- R15: A rule (with a parenthesis) in the middle",
        "- A list item that is no rule",
      ].join("\n"),
    );
    expect(parsed.problems).toEqual([]);
    expect(parsed.rules).toEqual([
      {
        id: "R12",
        text: "An end time cannot come before the start.",
        source: "ADR-0004",
        line: 4,
      },
      { id: "R13", text: "Prices are stored in cents", line: 5 },
      { id: "R14", text: "Bold ids read too", source: "SPEC-2.1", line: 6 },
      { id: "R15", text: "A rule (with a parenthesis) in the middle", line: 7 },
    ]);
  });

  it("reports a list item that starts with an id but is not a rule", () => {
    const parsed = parseRules("- R1 has no colon\n- R2:\n- R3: fine\n");
    expect(parsed.rules.map((rule) => rule.id)).toEqual(["R3"]);
    expect(parsed.problems).toEqual([
      { line: 1, message: "not a rule line: write `- ID: text`" },
      { line: 2, message: "R2 has no text" },
    ]);
  });

  it("follows the configured id pattern", () => {
    const parsed = parseRules("- REQ-7: Logged in users only\n- R1: not this kind\n", "REQ-\\d+");
    expect(parsed.rules).toEqual([{ id: "REQ-7", text: "Logged in users only", line: 1 }]);
  });
});

describe("tags", () => {
  it("reads one or several ids after the tag, and not an id that runs on", () => {
    expect(tagIdsInLine(`// ${TAG} R12`)).toEqual(["R12"]);
    expect(tagIdsInLine(`# ${TAG} R12 R13, R14 and R15`)).toEqual(["R12", "R13", "R14"]);
    expect(tagIdsInLine(`${TAG} R1x`)).toEqual([]);
    expect(tagIdsInLine(`${TAG}R1`)).toEqual([]);
    expect(tagIdsInLine(`/* ${TAG} R1 */ x /* ${TAG} R2 R1 */`)).toEqual(["R1", "R2"]);
  });

  it("parses git grep output, with or without a revision, leaving the rules file out", () => {
    const out = [
      `src/a.ts\x002\x00// ${TAG} R1 R2`,
      `docs/rules.md\x001\x00${TAG} R9`,
      "src/b.ts\x003\x00no tag here",
    ].join("\n");
    expect(parseTagGrep(out, DEFAULT_RULES)).toEqual([
      { file: "src/a.ts", line: 2, ids: ["R1", "R2"] },
    ]);
    expect(parseTagGrep(`abc:src/c.ts\x001\x00${TAG} R3`, DEFAULT_RULES, "abc")).toEqual([
      { file: "src/c.ts", line: 1, ids: ["R3"] },
    ]);
  });

  it("tells test files by the default globs", () => {
    const globs = DEFAULT_RULES.testGlobs;
    expect(isTestFile("src/a.test.ts", globs)).toBe(true);
    expect(isTestFile("pkg/x_test.go", globs)).toBe(true);
    expect(isTestFile("web/a.spec.tsx", globs)).toBe(true);
    expect(isTestFile("tests/unit/a.py", globs)).toBe(true);
    expect(isTestFile("src/tests/a.py", globs)).toBe(false);
    expect(isTestFile("src/a.ts", globs)).toBe(false);
  });
});

describe("reportRules and checkRules", () => {
  const parsed = parseRules("- R1: one\n- R2: two\n- R1: one again\n");
  const tags = [
    { file: "src/a.ts", line: 1, ids: ["R1"] },
    { file: "src/a.test.ts", line: 1, ids: ["R1"] },
    { file: "src/b.ts", line: 4, ids: ["R2", "R7"] },
  ];

  it("counts the files that tag each rule and the tests among them", () => {
    expect(reportRules(parsed.rules, tags, DEFAULT_RULES.testGlobs)).toEqual([
      {
        id: "R1",
        text: "one",
        line: 1,
        files: ["src/a.test.ts", "src/a.ts"],
        testFiles: ["src/a.test.ts"],
        tags: 2,
        tests: 1,
        tested: true,
      },
      {
        id: "R2",
        text: "two",
        line: 2,
        files: ["src/b.ts"],
        testFiles: [],
        tags: 1,
        tests: 0,
        tested: false,
      },
    ]);
  });

  it("reports a repeated id and a tag that names no rule", () => {
    expect(checkRules(parsed, tags, "docs/rules.md")).toEqual([
      {
        kind: "duplicate",
        file: "docs/rules.md",
        line: 3,
        id: "R1",
        message: "R1 is defined twice (first on line 1)",
      },
      {
        kind: "unknown-tag",
        file: "src/b.ts",
        line: 4,
        id: "R7",
        message: `${TAG} R7: no such rule in docs/rules.md`,
      },
    ]);
  });
});

describe("the rules config", () => {
  it("defaults, and fills what a partial object leaves out", () => {
    expect(Config.parse({ schema: 1 }).rules).toEqual(DEFAULT_RULES);
    expect(Config.parse({ schema: 1, rules: { path: "RULES.md" } }).rules).toEqual({
      ...DEFAULT_RULES,
      path: "RULES.md",
    });
    expect(Config.safeParse({ schema: 1, rules: { idPattern: "R(" } }).success).toBe(false);
  });
});

describe("cogit rules", () => {
  let dir: string;
  let root: string;
  let env: NodeJS.ProcessEnv;
  const write = async (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
  };

  beforeEach(async () => {
    dir = await tempDir();
    root = join(dir, "repo");
    await mkdir(root);
    env = {
      ...envFor(dir),
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };
    await run("git", ["-C", root, "init", "-q"], { env });
  });

  it("finds no tags where there are none", async () => {
    expect(await readRuleTags(root, DEFAULT_RULES, env)).toEqual([]);
  });

  it("sets the process exit code itself when no exit code hook is given", async () => {
    await write({ "docs/rules.md": "- R1: one\n- R1: again\n" });
    const before = process.exitCode;
    try {
      await createProgram(() => fakeIo(env)).parseAsync(["rules", "--check", "-C", root], {
        from: "user",
      });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
    }
  });

  it("says there is no rules file in a repository without one", async () => {
    const list = await collectRules(root, DEFAULT_RULES, env);
    expect(list).toEqual({
      version: 1,
      path: "docs/rules.md",
      found: false,
      rules: [],
      problems: [],
    });
    const io = fakeIo(env);
    const codes: number[] = [];
    await createProgram(() => io, { exitCode: (code) => codes.push(code) }).parseAsync(
      ["rules", "--check", "-C", root],
      { from: "user" },
    );
    expect(io.lines[0]).toBe("No rules file at docs/rules.md.");
    expect(codes).toEqual([]);
  });

  it("reads the working tree, untracked files included, and lists them as JSON", async () => {
    await write({
      "docs/rules.md": "- R1: Ends after starts (ADR-0001)\n- R2: Cents only\n",
      "src/time.ts": `// ${TAG} R1\n`,
    });
    const tags = await readRuleTags(root, DEFAULT_RULES, env);
    expect(tags).toEqual([{ file: "src/time.ts", line: 1, ids: ["R1"] }]);

    const io = fakeIo(env);
    await createProgram(() => io).parseAsync(["rules", "--json", "-C", root], { from: "user" });
    const list = JSON.parse(io.lines.join("\n")) as RulesList;
    expect(list.version).toBe(1);
    expect(list.rules.map((rule) => [rule.id, rule.tags, rule.tests, rule.tested])).toEqual([
      ["R1", 1, 0, false],
      ["R2", 0, 0, false],
    ]);

    // A tag in a test file makes the rule tested.
    await write({ "src/time.test.ts": `it("ends after", () => {}); // ${TAG} R1\n` });
    const text = fakeIo(env);
    await createProgram(() => text).parseAsync(["rules", "-C", root], { from: "user" });
    expect(text.lines).toEqual([
      "R1 Ends after starts (ADR-0001)",
      "  2 files · tested in 1 file",
      "R2 Cents only",
      "  0 files · no tag",
    ]);
  });

  it("--check exits 1 on a repeated id or a tag that names no rule", async () => {
    await write({
      "docs/rules.md": "- R1: one\n- R1: again\n- R2:\n",
      "src/a.ts": `${TAG} R1 R9\n`,
    });
    const io = fakeIo(env);
    const codes: number[] = [];
    await createProgram(() => io, { exitCode: (code) => codes.push(code) }).parseAsync(
      ["rules", "--check", "-C", root],
      { from: "user" },
    );
    expect(io.lines).toEqual([
      "docs/rules.md:2: R1 is defined twice (first on line 1)",
      "docs/rules.md:3: R2 has no text",
      `src/a.ts:1: ${TAG} R9: no such rule in docs/rules.md`,
    ]);
    expect(codes).toEqual([1]);

    await write({ "docs/rules.md": "- R1: one\n- R9: nine\n" });
    const clean = fakeIo(env);
    const after: number[] = [];
    await createProgram(() => clean, { exitCode: (code) => after.push(code) }).parseAsync(
      ["rules", "--check", "-C", root],
      { from: "user" },
    );
    expect(clean.lines).toEqual(["docs/rules.md: no problems."]);
    expect(after).toEqual([]);
  });

  it("adds a rule with the next number, creating the file", async () => {
    const io = fakeIo(env);
    await createProgram(() => io).parseAsync(
      ["rules", "add", "Prices are stored in cents.", "-C", root],
      { from: "user" },
    );
    expect(io.lines).toEqual(["docs/rules.md"]);
    expect(await readFile(join(root, "docs/rules.md"), "utf8")).toBe(
      "# Rules\n\n- R1: Prices are stored in cents.\n",
    );
    const second = fakeIo(env);
    await createProgram(() => second).parseAsync(
      ["rules", "add", "An end cannot come before the start.", "--source", "ADR-0004", "-C", root],
      { from: "user" },
    );
    expect(await readFile(join(root, "docs/rules.md"), "utf8")).toBe(
      "# Rules\n\n- R1: Prices are stored in cents.\n- R2: An end cannot come before the start. (ADR-0004)\n",
    );
  });

  it("numbers above the largest id the file already has", async () => {
    await write({ "docs/rules.md": "# Rules\n\n- R7: seven\n" });
    expect(await writeRule(root, "Eight.")).toEqual({
      file: "docs/rules.md",
      id: "R8",
      line: "- R8: Eight.",
    });
  });

  it("gives writers that meet no duplicate number", async () => {
    const written = await Promise.all(
      Array.from({ length: 5 }, (_, index) => writeRule(root, `Number ${index}.`)),
    );
    expect(written.map((rule) => rule.id).sort()).toEqual(["R1", "R2", "R3", "R4", "R5"]);
    expect((await readFile(join(root, "docs/rules.md"), "utf8")).match(/- R\d+:/g)).toHaveLength(5);
  });

  it("refuses an id pattern it cannot number", async () => {
    await expect(
      writeRule(root, "x", undefined, { ...DEFAULT_RULES, idPattern: "REQ-\\d+" }),
    ).rejects.toThrow("R\\d+");
  });

  it("turns a refused write into a CLI error", async () => {
    await expect(rulesAdd({ dir: root, io: fakeIo(env), text: "  " })).rejects.toThrow(
      "a rule needs text",
    );
    const outside = await noGitDir();
    await expect(rulesAdd({ dir: outside, io: fakeIo(env), text: "x" })).rejects.toThrow(
      "not in a git repository",
    );
  });
});
