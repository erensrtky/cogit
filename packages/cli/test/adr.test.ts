import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { adrLine, adrsCovering, globToRegExp, isAdrPath, loadAdrs, parseAdr } from "../src/adr.js";
import { adr, collectAdrs } from "../src/commands/adr.js";
import { init } from "../src/commands/init.js";
import { formatPr, type PrModel, pr, prAdrs } from "../src/commands/pr.js";
import { why } from "../src/commands/why.js";
import { createProgram } from "../src/program.js";
import type { Session } from "../src/schema/session.js";
import { projectPaths } from "../src/store/paths.js";
import { envFor, type FakeIo, fakeIo, tempDir } from "./helpers.js";

const run = promisify(execFile);
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "adr");

async function fixture(name: string): Promise<string> {
  return readFile(join(FIXTURES, name), "utf8");
}

describe("parseAdr", () => {
  it("reads start-project's format, with Turkish field names", async () => {
    const adr = parseAdr(await fixture("0001-start-project.md"), "docs/adr/0001-start-project.md");
    expect(adr).toEqual({
      id: "0001",
      file: "docs/adr/0001-start-project.md",
      title: "Only the repository layer reaches the database",
      status: "accepted",
      scope: ["src/db/**", "src/**/repo.ts"],
      supersedes: [],
      format: "start-project",
    });
  });

  it("reads MADR front matter", async () => {
    const adr = parseAdr(await fixture("0002-madr.md"), "docs/decisions/0002-madr.md");
    expect(adr).toMatchObject({
      id: "0002",
      title: "Use JSON:API for responses",
      status: "proposed",
      scope: ["src/api/*.ts", "lib"],
      format: "madr",
    });
  });

  it("reads a Nygard `## Status` section", async () => {
    const adr = parseAdr(await fixture("0003-nygard.md"), "doc/adr/0003-nygard.md");
    expect(adr).toMatchObject({
      id: "0003",
      title: "Record architecture decisions",
      status: "superseded",
      scope: [],
      format: "nygard",
    });
  });

  it("defaults a missing status to proposed and reads Supersedes", async () => {
    const adr = parseAdr(await fixture("0004-no-status.md"), "docs/adr/0004-no-status.md");
    expect(adr).toMatchObject({ status: "proposed", scope: ["src/log.ts"], supersedes: ["0003"] });
  });

  it("keeps an ADR without scope as context only", async () => {
    const adr = parseAdr(await fixture("0005-no-scope.md"), "docs/adr/0005-no-scope.md");
    expect(adr).toMatchObject({ status: "accepted", scope: [], title: "We write in English" });
    expect(adrsCovering([adr], "anything.ts")).toEqual([]);
  });

  it("uses what it can of a broken file and never throws", async () => {
    const adr = parseAdr(await fixture("0006-broken.md"), "docs/adr/0006-broken.md");
    expect(adr).toMatchObject({
      id: "0006",
      title: "0006-broken",
      status: "proposed",
      scope: [],
      supersedes: [],
    });
  });

  it("falls back to the field line when the Status section is empty", () => {
    const adr = parseAdr("# 1 X\n- Status: accepted\n## Status\n\n", "docs/adr/1.md");
    expect(adr).toMatchObject({ status: "accepted", format: "start-project" });
    expect(parseAdr("## Status\n## Next\nAccepted\n", "docs/adr/2.md").status).toBe("proposed");
  });

  it("counts deprecated and rejected as no longer binding", () => {
    expect(parseAdr("# 1 X\n- Status: deprecated\n", "docs/adr/1.md").status).toBe("superseded");
    expect(parseAdr("# 1 X\n- Status: Rejected\n", "docs/adr/1.md").status).toBe("superseded");
  });
});

describe("globs", () => {
  const match = (glob: string, path: string): boolean => globToRegExp(glob).test(path);

  it("spans directories only with **", () => {
    expect(match("src/db/**", "src/db/pool.ts")).toBe(true);
    expect(match("src/db/**", "src/db/a/b.ts")).toBe(true);
    expect(match("src/**/repo.ts", "src/repo.ts")).toBe(true);
    expect(match("src/**/repo.ts", "src/users/x/repo.ts")).toBe(true);
    expect(match("**/*.sql", "a/b/c.sql")).toBe(true);
    expect(match("src/*.ts", "src/a.ts")).toBe(true);
    expect(match("src/*.ts", "src/a/b.ts")).toBe(false);
    expect(match("src/?.ts", "src/a.ts")).toBe(true);
    expect(match("src/?.ts", "src/ab.ts")).toBe(false);
  });

  it("treats a plain path as the file or everything under it", () => {
    expect(match("lib", "lib/a.ts")).toBe(true);
    expect(match("./lib", "lib")).toBe(true);
    expect(match("lib", "library/a.ts")).toBe(false);
    expect(match("a.b", "axb")).toBe(false);
  });

  it("matches any of several globs, and leaves superseded ADRs out", () => {
    const base = { title: "T", supersedes: [], format: "start-project" as const };
    const live = {
      ...base,
      id: "1",
      file: "f1",
      status: "accepted" as const,
      scope: ["x/**", "y.ts"],
    };
    const old = { ...base, id: "2", file: "f2", status: "superseded" as const, scope: ["y.ts"] };
    expect(adrsCovering([live, old], "y.ts").map((a) => a.id)).toEqual(["1"]);
    expect(adrsCovering([live, old], "x/z.ts").map((a) => a.id)).toEqual(["1"]);
    expect(adrsCovering([live, old], "z.ts")).toEqual([]);
  });

  it("knows an ADR path", () => {
    expect(isAdrPath("docs/adr/0001-x.md")).toBe(true);
    expect(isAdrPath("docs/decisions/0001-x.md")).toBe(true);
    expect(isAdrPath("docs/adr/README.md")).toBe(false);
    expect(isAdrPath("src/adr/0001-x.md")).toBe(false);
    expect(isAdrPath("0001-x.md")).toBe(false);
  });

  it("marks a proposed ADR in its line", () => {
    expect(adrLine({ id: "7", title: "A  b", status: "proposed" })).toBe("ADR 7 A b (proposed)");
    expect(adrLine({ id: "7", title: "A", status: "accepted" })).toBe("ADR 7 A");
  });
});

describe("loadAdrs", () => {
  it("reads every ADR directory and skips files it cannot read", async () => {
    const root = await tempDir();
    await mkdir(join(root, "docs", "adr"), { recursive: true });
    await mkdir(join(root, "doc", "adr"), { recursive: true });
    for (const name of await readdir(FIXTURES))
      await copyFile(join(FIXTURES, name), join(root, "docs", "adr", name));
    await writeFile(join(root, "docs", "adr", "README.md"), "# index\n");
    await copyFile(join(FIXTURES, "0003-nygard.md"), join(root, "doc", "adr", "0009-other.md"));
    const locked = join(root, "docs", "adr", "0005-no-scope.md");
    await chmod(locked, 0o000);
    // chmod cannot lock a file for root or on Windows, so ask the file system.
    const unreadable = await readFile(locked).then(
      () => 0,
      () => 1,
    );
    const warnings: string[] = [];
    const adrs = await loadAdrs(root, (line) => warnings.push(line));
    expect(adrs.map((a) => a.file)).toEqual([
      "docs/adr/0001-start-project.md",
      "docs/adr/0002-madr.md",
      "docs/adr/0003-nygard.md",
      "docs/adr/0004-no-status.md",
      ...(unreadable ? [] : ["docs/adr/0005-no-scope.md"]),
      "docs/adr/0006-broken.md",
      "doc/adr/0009-other.md",
    ]);
    expect(warnings).toHaveLength(unreadable);
    expect(await loadAdrs(join(root, "missing"))).toEqual([]);
  });
});

function session(nodes: Session["nodes"]): Session {
  return {
    schema: 1,
    sessionId: "s1",
    agent: "claude-code",
    title: "Decide the database layer",
    startedAt: "2026-10-20T09:00:00.000Z",
    updatedAt: "2026-10-20T10:00:00.000Z",
    status: { goal: "", done: [], pending: [], next: "" },
    nodes,
  };
}

const H = "h111111111111";

describe("ADRs in why, pr and adr", () => {
  let dir: string;
  let root: string;
  let io: FakeIo;
  let env: NodeJS.ProcessEnv;
  const git = async (...args: string[]): Promise<string> =>
    (await run("git", ["-C", root, ...args], { env })).stdout.trim();
  const commit = async (
    files: Record<string, string>,
    subject: string,
    thought?: string,
  ): Promise<void> => {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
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
    await commit({ "base.txt": "base\n" }, "base");
    await git("branch", "main");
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
            title: "Keep queries in one layer",
            at: "2026-10-20T09:00:00.000Z",
            why: "Scattered SQL broke twice.",
          },
        ]),
      ),
    );
  });

  it("leaves why and pr as they were in a repository without ADRs", async () => {
    await commit({ "src/db/pool.ts": "pool\n" }, "feat: pool", H);
    await why({ dir: root, file: "src/db/pool.ts", io });
    expect(io.lines.join("\n")).not.toMatch(/Decisions covering/);
    const model = await pr({ dir: root, io: fakeIo(env) });
    expect(model.adrs).toBeUndefined();
    expect(
      formatPr(model, { includeFiles: true, includeSummaries: true, includeShapes: true }),
    ).not.toMatch(/Decisions this PR/);
  });

  it("lists the covering ADRs under why, proposed marked, superseded hidden", async () => {
    await commit(
      {
        "docs/adr/0001-db.md": await fixture("0001-start-project.md"),
        "docs/adr/0002-api.md": "# 0002 Pool size is fixed\n- Scope: src/db/pool.ts\n",
        "docs/adr/0003-old.md":
          "# 0003 Pool grows\n- Status: superseded\n- Scope: src/db/pool.ts\n",
      },
      "docs: decisions",
      H,
    );
    await commit({ "src/db/pool.ts": "pool\n" }, "feat: pool", H);
    await why({ dir: root, file: "src/db/pool.ts:1", io });
    const text = io.lines.join("\n");
    expect(text).toContain("Decisions covering this file:");
    expect(text).toContain(
      "  ADR 0001 Only the repository layer reaches the database — docs/adr/0001-db.md",
    );
    expect(text).toContain("  ADR 0002 Pool size is fixed (proposed) — docs/adr/0002-api.md");
    expect(text).not.toContain("0003");
    // The block sits under the chain.
    expect(io.lines.indexOf("Decisions covering this file:")).toBeGreaterThan(
      io.lines.findIndex((line) => line.includes("Keep queries in one layer")),
    );
  });

  it("prints the block under the empty-chain line too", async () => {
    await commit({ "docs/adr/0001-db.md": await fixture("0001-start-project.md") }, "docs: adr");
    await commit({ "src/db/pool.ts": "pool\n" }, "feat: pool");
    await why({ dir: root, file: "src/db/pool.ts", io });
    expect(io.lines[0]).toMatch(/^No decisions or rejected alternatives/);
    expect(io.lines.slice(1)).toEqual([
      "",
      "Decisions covering this file:",
      "  ADR 0001 Only the repository layer reaches the database — docs/adr/0001-db.md",
    ]);
  });

  it("names the ADRs a pull request falls under and the ones it changes", async () => {
    await commit({ "docs/adr/0001-db.md": await fixture("0001-start-project.md") }, "docs: adr");
    await git("branch", "-f", "main");
    await commit({ "src/db/pool.ts": "pool\n", "src/other.ts": "x\n" }, "feat: pool", H);
    await commit(
      {
        "docs/adr/0001-db.md": (await fixture("0001-start-project.md")).replace(
          "accepted",
          "superseded",
        ),
        "docs/adr/0002-new.md": "# 0002 Pools live in src/pool\n- Scope: docs/never/**\n",
      },
      "docs: replace the db decision",
      H,
    );
    const model = await pr({ dir: root, base: "main", io });
    expect(model.adrs).toEqual([
      {
        id: "0001",
        file: "docs/adr/0001-db.md",
        title: "Only the repository layer reaches the database",
        status: "superseded",
        files: [],
        changed: true,
      },
      {
        id: "0002",
        file: "docs/adr/0002-new.md",
        title: "Pools live in src/pool",
        status: "proposed",
        files: [],
        changed: true,
        added: true,
      },
    ]);
    const text = io.lines.join("\n");
    expect(text).toContain("<summary><strong>Decisions this PR falls under</strong></summary>");
    expect(text).toContain(
      '- <a id="adr-0002"></a>ADR 0002 Pools live in src/pool (proposed) — `docs/adr/0002-new.md` — added in this PR',
    );
    // The band names both ADR files, and the decisions layer comes before the thoughts.
    expect(text).toContain("- [ADR 0001 changed](#adr-0001)");
    expect(text).toContain("- [ADR 0002 added](#adr-0002)");
    expect(text.indexOf("Decisions this PR")).toBeLessThan(text.indexOf("<strong>Thoughts"));
  });

  it("matches changed files to the scope and lists a deleted ADR by path", async () => {
    await commit(
      {
        "docs/adr/0001-db.md": await fixture("0001-start-project.md"),
        "docs/adr/0002-gone.md": "# 0002 Gone\n",
      },
      "docs: adr",
    );
    await git("rm", "-q", "docs/adr/0002-gone.md");
    await git("commit", "-q", "-m", "docs: drop 0002");
    await commit({ "src/db/pool.ts": "pool\n", "src/users/repo.ts": "r\n" }, "feat: pool");
    const changes = ["src/db/pool.ts", "src/users/repo.ts", "src/x.ts", "docs/adr/0002-gone.md"];
    const adrs = await prAdrs(root, changes);
    expect(adrs).toEqual([
      {
        id: "0001",
        file: "docs/adr/0001-db.md",
        title: "Only the repository layer reaches the database",
        status: "accepted",
        files: ["src/db/pool.ts", "src/users/repo.ts"],
        changed: false,
      },
      {
        id: "0002",
        file: "docs/adr/0002-gone.md",
        title: "0002-gone",
        status: "proposed",
        files: [],
        changed: true,
        removed: true,
      },
    ]);
    const model = { adrs } as unknown as PrModel;
    const text = formatPr(
      { ...model, goals: [], sessions: [], thoughts: [], unlinked: [], policy: "share" } as PrModel,
      { includeFiles: true, includeSummaries: true, includeShapes: true },
    );
    expect(text).toContain(
      '- <a id="adr-0001"></a>ADR 0001 Only the repository layer reaches the database — `docs/adr/0001-db.md`\n' +
        "  - `src/db/pool.ts`\n  - `src/users/repo.ts`",
    );
    expect(text).toContain(
      `- <a id="adr-0002"></a>ADR 0002 — \`docs/adr/0002-gone.md\` — removed in this PR`,
    );
  });

  it("lists ADRs with the thought behind their first commit", async () => {
    await commit({ "docs/adr/0001-db.md": await fixture("0001-start-project.md") }, "docs: adr", H);
    await commit({ "docs/adr/0001-db.md": "# 0001 Renamed\n- Status: accepted\n" }, "docs: edit");
    await commit({ "docs/decisions/0002-madr.md": await fixture("0002-madr.md") }, "docs: madr");
    const list = await adr({ dir: root, io, json: true });
    expect(list.version).toBe(1);
    expect(list.adrs).toEqual([
      {
        id: "0001",
        file: "docs/adr/0001-db.md",
        title: "Renamed",
        status: "accepted",
        scope: [],
        supersedes: [],
        format: "start-project",
        origin: { messageId: H, label: "m1", sessionId: "s1", title: "Keep queries in one layer" },
      },
      {
        id: "0002",
        file: "docs/decisions/0002-madr.md",
        title: "Use JSON:API for responses",
        status: "proposed",
        scope: ["src/api/*.ts", "lib"],
        supersedes: [],
        format: "madr",
        origin: null,
      },
    ]);
    expect(JSON.parse(io.lines.join("\n"))).toEqual(list);

    const text = fakeIo(env);
    await createProgram(() => text).parseAsync(["adr", "-C", root], { from: "user" });
    expect(text.lines).toEqual([
      "0001  accepted  Renamed",
      "  file: docs/adr/0001-db.md",
      "  scope: — (context only)",
      `  from: ${H.slice(0, 8)}  s1:m1  Keep queries in one layer`,
      "",
      "0002  proposed  Use JSON:API for responses",
      "  file: docs/decisions/0002-madr.md",
      "  scope: src/api/*.ts, lib",
    ]);
  });

  it("leaves the origin empty when git cannot read the history", async () => {
    const plain = await tempDir();
    await mkdir(join(plain, "docs", "adr"), { recursive: true });
    await copyFile(join(FIXTURES, "0004-no-status.md"), join(plain, "docs", "adr", "0004-x.md"));
    const entries = await collectAdrs(root, plain, env);
    expect(entries.map((entry) => [entry.id, entry.origin])).toEqual([["0004", null]]);
  });

  it("says when there are no ADRs", async () => {
    await adr({ dir: root, io });
    expect(io.lines).toEqual(["No ADRs found in docs/adr, docs/decisions, doc/adr."]);
  });
});
