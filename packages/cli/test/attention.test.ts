import { execFile } from "node:child_process";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildAttention,
  dependencyNames,
  diffRules,
  isMigration,
  newDependencies,
  prRules,
} from "../src/attention.js";
import { init } from "../src/commands/init.js";
import { pr } from "../src/commands/pr.js";
import { why } from "../src/commands/why.js";
import { createProgram } from "../src/program.js";
import { DEFAULT_RULES, parseRules } from "../src/rules.js";
import type { Session } from "../src/schema/session.js";
import { projectPaths } from "../src/store/paths.js";
import { envFor, type FakeIo, fakeIo, tempDir } from "./helpers.js";

const run = promisify(execFile);
const TAG = `@${"rule"}`;

describe("diffRules and prRules", () => {
  const base = parseRules("- R1: one\n- R2: two (ADR-1)\n- R3: three\n").rules;
  const head = parseRules("- R1: one\n- R2: two, changed (ADR-1)\n- R4: four\n").rules;

  it("compares the two ends by id", () => {
    const diff = diffRules(base, head);
    expect(diff.added.map((rule) => rule.id)).toEqual(["R4"]);
    expect(diff.changed.map((pair) => [pair.before.text, pair.after.text])).toEqual([
      ["two", "two, changed"],
    ]);
    expect(diff.removed.map((rule) => rule.id)).toEqual(["R3"]);
  });

  it("lists changes in file order, then removals, then rules only touched", () => {
    const rules = prRules({
      base,
      head,
      headTags: [
        { file: "src/a.ts", line: 1, ids: ["R1", "R4"] },
        { file: "src/a.test.ts", line: 1, ids: ["R2"] },
        { file: "src/old.ts", line: 1, ids: ["R1"] },
      ],
      changedFiles: ["src/a.ts", "docs/rules.md"],
      testGlobs: DEFAULT_RULES.testGlobs,
    });
    expect(rules).toEqual([
      {
        id: "R2",
        text: "two, changed",
        oldText: "two",
        source: "ADR-1",
        change: "changed",
        tested: true,
        files: [],
      },
      { id: "R4", text: "four", change: "added", tested: false, files: ["src/a.ts"] },
      { id: "R3", text: "three", change: "removed", tested: false, files: [] },
      { id: "R1", text: "one", change: "touched", tested: false, files: ["src/a.ts"] },
    ]);
    expect(
      buildAttention({ rules, adrs: [], dependencies: [], migrations: [], unlinked: [] }),
    ).toEqual([
      { kind: "rule-changed", text: "R2 changed", anchor: "rule-R2" },
      { kind: "rule-added", text: "R4 added", anchor: "rule-R4" },
      { kind: "rule-removed", text: "R3 removed", anchor: "rule-R3" },
      { kind: "rule-untested", text: "R4 has no test", anchor: "rule-R4" },
      { kind: "rule-untested", text: "R1 has no test", anchor: "rule-R1" },
    ]);
  });
});

describe("new dependencies", () => {
  it("reads package.json and composer.json, and skips a broken one", () => {
    const before = JSON.stringify({ dependencies: { react: "1" } });
    const after = JSON.stringify({
      dependencies: { react: "2", zod: "4" },
      devDependencies: { vitest: "3" },
    });
    expect(newDependencies("package.json", before, after)).toEqual(["vitest", "zod"]);
    expect(newDependencies("web/package.json", undefined, after)).toEqual([
      "react",
      "vitest",
      "zod",
    ]);
    expect(newDependencies("package.json", before, "{ broken")).toEqual([]);
    expect(newDependencies("package.json", before, "[]")).toEqual([]);
    expect([...dependencyNames("notes.txt", "react")]).toEqual([]);
    expect(newDependencies("package.json", before, undefined)).toEqual([]);
    expect(
      newDependencies(
        "composer.json",
        '{"require":{"php":"^8"}}',
        '{"require":{"php":"^8","guzzlehttp/guzzle":"^7"},"require-dev":{"phpunit/phpunit":"^11"}}',
      ),
    ).toEqual(["guzzlehttp/guzzle", "phpunit/phpunit"]);
  });

  it("reads requirements, pyproject, Cargo and go.mod by lines and sections", () => {
    expect([
      ...dependencyNames(
        "requirements-dev.txt",
        "# tools\nrequests>=2\n-r base.txt\nDjango_Rest==3 ; python_version>'3'\n",
      ),
    ]).toEqual(["requests", "django-rest"]);
    const pyproject = [
      "[project]",
      'name = "x"',
      "dependencies = [",
      '  "httpx>=0.27",',
      '  "pydantic",',
      "]",
      "[project.optional-dependencies]",
      'dev = ["pytest"]',
      "[tool.poetry.dependencies]",
      'python = "^3.12"',
      'rich = "*"',
    ].join("\n");
    expect([...dependencyNames("pyproject.toml", pyproject)].sort()).toEqual([
      "httpx",
      "pydantic",
      "pytest",
      "rich",
    ]);
    const cargo = [
      "[package]",
      'name = "x"',
      "[dependencies]",
      'serde = "1"',
      "[dev-dependencies]",
      'insta = "1"',
      "[dependencies.tokio]",
      'version = "1"',
    ].join("\n");
    expect([...dependencyNames("Cargo.toml", cargo)].sort()).toEqual(["insta", "serde", "tokio"]);
    const gomod = [
      "module example.com/x",
      "require github.com/a/b v1.0.0",
      "require (",
      "  github.com/c/d v2.0.0 // indirect",
      ")",
    ].join("\n");
    expect([...dependencyNames("go.mod", gomod)]).toEqual(["github.com/a/b", "github.com/c/d"]);
  });

  it("tells migrations and schema files by their path", () => {
    expect(isMigration("db/migrations/001_init.rb")).toBe(true);
    expect(isMigration("app/migrate/x.ts")).toBe(true);
    expect(isMigration("sql/seed.sql")).toBe(true);
    expect(isMigration("prisma/schema.prisma")).toBe(true);
    expect(isMigration("src/schema/config.ts")).toBe(false);
  });
});

function session(nodes: Session["nodes"]): Session {
  return {
    schema: 1,
    sessionId: "s1",
    agent: "claude-code",
    title: "Rules",
    startedAt: "2026-10-20T09:00:00.000Z",
    updatedAt: "2026-10-20T10:00:00.000Z",
    status: { goal: "", done: [], pending: [], next: "" },
    nodes,
  };
}

const H = "h222222222222";

describe("the band and the rules layer in pr and why", () => {
  let dir: string;
  let root: string;
  let io: FakeIo;
  let env: NodeJS.ProcessEnv;
  const git = async (...args: string[]): Promise<string> =>
    (await run("git", ["-C", root, ...args], { env })).stdout.trim();
  const write = async (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
  };
  const commit = async (files: Record<string, string>, subject: string, thought?: string) => {
    await write(files);
    await git("add", ...Object.keys(files));
    const args = ["commit", "-q", "-m", subject];
    if (thought !== undefined) args.push("-m", `Thought: ${thought}`);
    await git(...args);
  };

  beforeEach(async () => {
    dir = await tempDir();
    root = join(dir, "proj");
    await mkdir(root);
    env = {
      ...envFor(dir),
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };
    io = fakeIo(env);
    await run("git", ["-C", root, "init", "-q", "-b", "master"], { env });
    await git("config", "user.email", "t@example.com");
    await git("config", "user.name", "Tester");
    await init(
      root,
      { name: "proj", git: "share", retention: "keep", language: "auto" },
      fakeIo(env),
    );
    await writeFile(
      projectPaths(root).session("s1"),
      JSON.stringify(
        session([
          {
            id: H,
            parent: null,
            kind: "message",
            title: "Keep end times after start times",
            at: "2026-10-20T09:00:00.000Z",
          },
        ]),
      ),
    );
  });

  it("adds only the rule-free lines in a repository without a rules file", async () => {
    await commit(
      { "package.json": JSON.stringify({ dependencies: { react: "1" } }) },
      "chore: start",
    );
    await git("branch", "main");
    await commit(
      { "package.json": JSON.stringify({ dependencies: { react: "1", zod: "4" } }) },
      "feat: validate",
      H,
    );
    await commit(
      {
        "db/migrations/001.sql": "create table t();\n",
        "web/package.json": JSON.stringify({ devDependencies: { vite: "7" } }),
      },
      "feat: table",
    );
    const model = await pr({ dir: root, base: "main", io });
    expect(model.rules).toEqual([]);
    const short = (await git("rev-parse", "--short", "HEAD")).trim();
    expect(model.attention).toEqual([
      {
        kind: "dependency",
        text: "new dependency: zod",
        anchor: `thought-${H}`,
        file: "package.json",
      },
      {
        kind: "dependency",
        text: "new dependency: vite",
        anchor: `commit-${short}`,
        file: "web/package.json",
      },
      {
        kind: "migration",
        text: "migration: db/migrations/001.sql",
        anchor: `commit-${short}`,
        file: "db/migrations/001.sql",
      },
      { kind: "unlinked", text: `commit ${short} has no thought`, anchor: `commit-${short}` },
    ]);
    const text = io.lines.join("\n");
    expect(text.startsWith("## 4 things to look at\n- [new dependency: zod](#thought-")).toBe(true);
    expect(text).not.toContain("<strong>Rules");
    expect(text).toContain("## Goal");
  });

  it("says a changed rule changed and shows the old and the new text", async () => {
    await commit(
      {
        "docs/rules.md": "- R13: Ends come after starts. (ADR-0004)\n",
        "src/time.ts": `// ${TAG} R13\nexport const x = 1;\n`,
      },
      "docs: rules",
    );
    await git("branch", "main");
    await commit(
      {
        "docs/rules.md": "- R13: Ends come strictly after starts. (ADR-0004)\n",
        "src/time.ts": `// ${TAG} R13\nexport const x = 2;\n`,
      },
      "fix: strict",
      H,
    );
    // An edit not yet committed stays out of the description.
    await write({ "docs/rules.md": "- R13: Uncommitted text.\n" });
    const model = await pr({ dir: root, base: "main", io });
    expect(model.rules).toEqual([
      {
        id: "R13",
        text: "Ends come strictly after starts.",
        oldText: "Ends come after starts.",
        source: "ADR-0004",
        change: "changed",
        tested: false,
        files: ["src/time.ts"],
      },
    ]);
    expect(model.thoughts[0]?.rules).toEqual(["R13"]);
    expect(model.attention.map((item) => item.text)).toEqual(["R13 changed", "R13 has no test"]);
    const text = io.lines.join("\n");
    expect(text).toContain("- [R13 changed](#rule-R13)");
    expect(text).toContain(
      '- <a id="rule-R13"></a>**R13** Ends come strictly after starts. — changed · no test · ADR-0004',
    );
    expect(text).toContain("  - was: ~~Ends come after starts.~~");
    expect(text.indexOf("<strong>Rules")).toBeLessThan(text.indexOf("## Goal"));
    expect(text).toContain("Rules: R13");
  });

  it("counts a rule as tested once a test file tags it too", async () => {
    await commit({ "docs/rules.md": "- R1: Cents only\n" }, "docs: rules");
    await git("branch", "main");
    await commit({ "src/price.ts": `// ${TAG} R1\n` }, "feat: price", H);
    let model = await pr({ dir: root, base: "main", io: fakeIo(env) });
    expect(model.rules.map((rule) => [rule.id, rule.change, rule.tested])).toEqual([
      ["R1", "touched", false],
    ]);
    expect(model.attention.map((item) => item.text)).toEqual(["R1 has no test"]);

    await commit({ "src/price.test.ts": `// ${TAG} R1\n` }, "test: price", H);
    model = await pr({ dir: root, base: "main", io: fakeIo(env) });
    expect(model.rules.map((rule) => [rule.id, rule.change, rule.tested])).toEqual([
      ["R1", "touched", true],
    ]);
    expect(model.attention).toEqual([]);
  });

  it("reads test results: a failing test in the band, stale results said instead", async () => {
    await commit(
      { "docs/rules.md": "- R1: Cents only\n- R12: Ends after starts\n" },
      "docs: rules",
    );
    await git("branch", "main");
    await commit(
      { "src/price.ts": `// ${TAG} R1 R12\n`, "src/price.test.ts": `// ${TAG} R1\n` },
      "feat: price",
      H,
    );
    await createProgram(() => fakeIo(env)).parseAsync(
      ["config", "set", "rules", JSON.stringify({ testResults: ["reports/junit.xml"] })],
      { from: "user" },
    );
    await write({
      "reports/junit.xml":
        '<testsuite><testcase name="R12 rejects an end before the start"><failure/></testcase>' +
        '<testcase name="cents" classname="src/price.test.ts"/></testsuite>',
    });
    let out = fakeIo(env);
    let model = await pr({ dir: root, base: "main", io: out });
    expect(model.rules.map((rule) => [rule.id, rule.tested, rule.testStatus])).toEqual([
      ["R1", true, "passing"],
      ["R12", false, "failing"],
    ]);
    expect(model.attention.map((item) => item.text)).toEqual(["R12's test is failing"]);
    expect(out.lines.join("\n")).toContain("— test failing");

    const old = new Date("2000-01-01T00:00:00Z");
    await utimes(join(root, "reports/junit.xml"), old, old);
    out = fakeIo(env);
    model = await pr({ dir: root, base: "main", io: out });
    expect(model.rules.map((rule) => rule.testStatus)).toEqual([undefined, undefined]);
    expect(model.attention.map((item) => item.text)).toEqual([
      "test results are older than the head",
      "R12 has no test",
    ]);
  });

  it("why names the rules a file tags, with their text", async () => {
    await commit(
      {
        "docs/rules.md": "- R1: Cents only (SPEC-3)\n",
        "src/price.ts": `// ${TAG} R1 R5\n`,
      },
      "feat: price",
      H,
    );
    await why({ dir: root, file: "src/price.ts", io });
    const text = io.lines.join("\n");
    expect(text).toContain(
      "Rules on this file:\n  R1 Cents only (SPEC-3)\n  R5 (no such rule in docs/rules.md)",
    );

    await rm(join(root, "docs", "rules.md"));
    const without = fakeIo(env);
    await why({ dir: root, file: "src/price.ts", io: without });
    expect(without.lines.join("\n")).not.toContain("Rules on this file");
  });
});
