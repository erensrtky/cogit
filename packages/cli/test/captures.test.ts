import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { loadAdrs } from "../src/adr.js";
import {
  currentBranch,
  distillAtClose,
  distillPrompt,
  distillSession,
  formatProposal,
  parseDistillAnswer,
  sessionSource,
} from "../src/captures.js";
import { buildProject } from "../src/commands/build.js";
import {
  acceptCandidateCommand,
  candidates,
  dismissCandidateCommand,
  distill,
  formatCandidates,
} from "../src/commands/captures.js";
import { closeSession } from "../src/commands/close.js";
import { configSet } from "../src/commands/config.js";
import { init } from "../src/commands/init.js";
import { sessionWrite } from "../src/commands/session.js";
import { createProgram } from "../src/program.js";
import type { Session } from "../src/schema/session.js";
import {
  acceptCandidate,
  addCandidates,
  CAPTURES_SCHEMA,
  type CandidateDraft,
  type CaptureItem,
  type Captures,
  canTransition,
  dismissCandidate,
  readCaptures,
} from "../src/store/captures.js";
import { withLock } from "../src/store/lock.js";
import { projectPaths } from "../src/store/paths.js";
import { candidateInput, hasDecisionWork, scopeGlobs } from "../src/view/captures.js";
import { DATA_ELEMENT_ID } from "../src/view/model.js";
import {
  envFor,
  type FakeIo,
  fakeIo,
  noGitDir,
  pathWith,
  T0,
  tempDir,
  writeFakeClaude,
} from "./helpers.js";

const run = promisify(execFile);

const TEMPLATE = `<!doctype html><html><body><div id="root"></div>
    <script id="${DATA_ELEMENT_ID}" type="application/json"></script></body></html>`;

const NOW = "2026-10-21T10:00:00.000Z";

const draft = (over: Partial<CandidateDraft> = {}): CandidateDraft => ({
  title: "Only the repository layer reaches the database",
  context: "Queries were spread over the handlers.",
  decision: "Only src/db talks to the database.",
  consequences: "A new query means a new repository function.",
  scope: ["src/db/**"],
  sources: ["m1"],
  ...over,
});

/** A session that moved the queries into one layer: a lasting decision. */
const decided = (): Session => ({
  schema: 1,
  sessionId: "s1",
  agent: "claude-code",
  title: "Database layer",
  startedAt: T0,
  updatedAt: T0,
  status: { goal: "", done: [], pending: [], next: "" },
  nodes: [
    {
      id: "m1",
      parent: null,
      kind: "message",
      title: "Move every query into src/db",
      why: "handlers should not know SQL",
      at: T0,
      decidedBy: "user",
      alternatives: [{ option: "an ORM", why: "too heavy" }],
      agentDecisions: [{ title: "one pool", why: "fewer connections" }],
      files: ["src/db/pool.ts", "src/db/users.ts", "README.md"],
    },
  ],
});

/** A session that only fixed a bug: no lasting decision. */
const bugfix = (): Session => ({
  ...decided(),
  sessionId: "s2",
  title: "Fix the off-by-one",
  nodes: [
    {
      id: "m1",
      parent: null,
      kind: "message",
      title: "Fix the off-by-one in paging",
      at: T0,
      files: ["src/page.ts"],
    },
  ],
});

/** A session that touched nothing. */
const chat = (): Session => ({
  ...decided(),
  sessionId: "s3",
  title: "Chat",
  nodes: [{ id: "m1", parent: null, kind: "message", title: "What is an ADR?", at: T0 }],
});

describe("the pass's input", () => {
  it("turns touched files into folder globs, dropping repeats and paths that leave", () => {
    expect(
      scopeGlobs(["src/db/pool.ts", "./src/db/users.ts", "README.md", "../x/y.ts", "/abs.ts", " "]),
    ).toEqual(["src/db/**", "README.md"]);
    expect(scopeGlobs(["a/1.ts", "b/2.ts", "c/3.ts"], 2)).toEqual(["a/**", "b/**"]);
    expect(scopeGlobs(["src\\win\\path.ts"])).toEqual(["src/win/**"]);
  });

  it("carries each message's reasons, rejected options and files", () => {
    const input = candidateInput(sessionSource(decided()));
    expect(input.scopes).toEqual(["src/db/**", "README.md"]);
    expect(input.messages[0]).toMatchObject({
      id: "m1",
      title: "Move every query into src/db",
      why: "handlers should not know SQL",
      decidedBy: "user",
      rejected: ["an ORM: too heavy"],
      agentChoices: ["one pool: fewer connections"],
    });
    expect(candidateInput({ sessionId: "x", title: "", messages: [] }).title).toBe("x");
  });

  it("calls the model only for a session that touched files or landed a commit", () => {
    expect(hasDecisionWork(sessionSource(decided()))).toBe(true);
    expect(hasDecisionWork(sessionSource(chat()))).toBe(false);
    const committed = sessionSource({
      ...chat(),
      nodes: [{ id: "m1", parent: null, kind: "message", title: "x", commits: ["abcdef1"] }],
    });
    expect(hasDecisionWork(committed)).toBe(true);
  });
});

describe("the pass's prompt and answer", () => {
  const input = () => candidateInput(sessionSource(decided()));

  it("names the messages, the globs it may use and what it must not propose again", () => {
    const prompt = distillPrompt(
      input(),
      {
        adrs: ["Use JSON:API"],
        rules: ["Prices are stored in cents."],
        dismissed: ["Tabs over spaces"],
        known: ["One pool"],
      },
      "auto",
    );
    expect(prompt).toContain("- m1: Move every query into src/db");
    expect(prompt).toContain("    rejected: an ORM: too heavy");
    expect(prompt).toContain("    files: src/db/pool.ts, src/db/users.ts, README.md");
    expect(prompt).toContain("Existing ADRs (never propose these again):\n- Use JSON:API");
    expect(prompt).toContain(
      "Existing rules (never propose these again):\n- Prices are stored in cents.",
    );
    expect(prompt).toContain(
      "Dismissed by the user (never propose these again):\n- Tabs over spaces",
    );
    expect(prompt).toContain("- One pool");
    expect(prompt).toContain("Scope globs you may use:\n- src/db/**\n- README.md");
    expect(prompt).toContain("the conversation's language");
    const bare = distillPrompt(
      candidateInput({ sessionId: "x", title: "", messages: [] }),
      { adrs: [], rules: [], dismissed: [], known: [] },
      "Turkish",
    );
    expect(bare).toContain("in Turkish");
    expect(bare).toContain("Scope globs you may use:\n(none)");
    expect(bare).not.toContain("Existing ADRs");
  });

  it("keeps only globs from the list and ids of the session's messages", () => {
    const answer = JSON.stringify({
      candidates: [
        {
          title: " Only  src/db \n talks to the database ",
          context: "why",
          decision: "what",
          consequences: 3,
          scope: ["src/db/**", "src/**", "src/db/**", 7],
          sources: ["m1", "m9"],
        },
        { title: "no decision" },
        { decision: "no title" },
        "junk",
        { title: "B", decision: "b" },
        { title: "C", decision: "c" },
        { title: "D", decision: "d" },
      ],
    });
    const drafts = parseDistillAnswer(`\`\`\`json\n${answer}\n\`\`\``, input());
    expect(drafts).toHaveLength(3);
    expect(drafts[0]).toEqual({
      kind: "decision",
      title: "Only src/db talks to the database",
      context: "why",
      decision: "what",
      consequences: "",
      scope: ["src/db/**"],
      sources: ["m1"],
    });
    expect(parseDistillAnswer('{"candidates": "none"}', input())).toEqual([]);
    // A rule carries its text and source; no decision body or scope is needed.
    expect(
      parseDistillAnswer(
        JSON.stringify({
          candidates: [{ kind: "rule", text: "Prices are stored in cents.", source: "ADR-0004" }],
        }),
        input(),
      ),
    ).toEqual([
      {
        kind: "rule",
        title: "Prices are stored in cents.",
        context: "",
        decision: "",
        consequences: "",
        scope: [],
        sources: [],
        ruleSource: "ADR-0004",
      },
    ]);
  });

  it("prints a dry run's candidates", () => {
    expect(
      formatProposal({ sessionId: "s1", sessionTitle: "T", candidates: [draft()], added: [] }),
    ).toEqual([
      'Session s1 "T":',
      "  + Only the repository layer reaches the database  (src/db/**)",
    ]);
    expect(
      formatProposal({
        sessionId: "s1",
        sessionTitle: "T",
        candidates: [draft({ scope: [] })],
        added: [],
      })[1],
    ).toBe("  + Only the repository layer reaches the database");
    expect(
      formatProposal({ sessionId: "s1", sessionTitle: "T", candidates: [], added: [] }),
    ).toEqual(['Session s1 "T": no lasting decision']);
  });
});

/** An initialized project that is its own git repository, so ADRs land inside it. */
async function project(dir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const root = join(dir, "proj");
  await mkdir(root);
  await run("git", ["init", "-q", root]);
  await init(root, { name: "proj", retention: "keep", language: "auto" }, fakeIo(env));
  return root;
}

describe("the candidate store", () => {
  let dir: string;
  let root: string;

  beforeEach(async () => {
    dir = await tempDir();
    root = await project(dir, envFor(dir));
  });

  it("adds candidates once, whatever their state, and only from suggested moves on", async () => {
    const [first] = await addCandidates(root, "s1", [draft(), draft({ title: "  " })], NOW);
    expect(first).toMatchObject({ state: "suggested", source: { sessionId: "s1" } });
    await dismissCandidate(root, first?.id as string, NOW);
    // A dismissed decision stays dismissed, even reworded in case only.
    const again = await addCandidates(
      root,
      "s2",
      [draft({ title: "ONLY the repository layer reaches the database" })],
      NOW,
    );
    expect(again).toEqual([]);
    expect(canTransition("suggested", "accepted")).toBe(true);
    expect(canTransition("dismissed", "accepted")).toBe(false);
    await expect(dismissCandidate(root, first?.id as string, NOW)).rejects.toThrow(
      "was already dismissed",
    );
    await expect(dismissCandidate(root, "c00000000", NOW)).rejects.toThrow("no decision candidate");
    await expect(addCandidates(root, "bad id!", [draft()], NOW)).rejects.toThrow(
      "not a session id",
    );
  });

  it("accepts a candidate into a proposed ADR the reader reads back", async () => {
    const [item] = await addCandidates(root, "s1", [draft()], NOW);
    const accepted = await acceptCandidate(root, root, item?.id as string, NOW);
    expect(accepted).toMatchObject({
      state: "accepted",
      adrFile: "docs/adr/0001-only-the-repository-layer-reaches-the-database.md",
    });
    const [adr] = await loadAdrs(root);
    expect(adr).toMatchObject({
      file: accepted.adrFile,
      title: "Only the repository layer reaches the database",
      status: "proposed",
      scope: ["src/db/**"],
    });
    const text = await readFile(join(root, accepted.adrFile as string), "utf8");
    expect(text).toContain("## Decision\n\nOnly src/db talks to the database.\n");
    // Accepting twice writes no second file.
    await expect(acceptCandidate(root, root, item?.id as string, NOW)).rejects.toThrow(
      "was already accepted",
    );
    expect(await loadAdrs(root)).toHaveLength(1);
  });

  it("stores a rule with its branch and writes it to the rules file, not an ADR", async () => {
    const [item] = await addCandidates(
      root,
      "s1",
      [{ kind: "rule", title: "Prices are stored in cents.", ruleSource: "ADR-0004" }],
      NOW,
      "feat/x",
    );
    expect(item).toMatchObject({
      kind: "rule",
      branch: "feat/x",
      decision: "",
      ruleSource: "ADR-0004",
      state: "suggested",
    });
    const accepted = await acceptCandidate(root, root, item?.id as string, NOW);
    expect(accepted).toMatchObject({ state: "accepted", ruleFile: "docs/rules.md" });
    expect(await readFile(join(root, "docs/rules.md"), "utf8")).toBe(
      "# Rules\n\n- R1: Prices are stored in cents. (ADR-0004)\n",
    );
    expect(await loadAdrs(root)).toHaveLength(0);
  });

  it("reads a schema 3 file from before kind and branch with their defaults", async () => {
    const paths = projectPaths(root);
    await mkdir(join(paths.captures, ".."), { recursive: true });
    await writeFile(
      paths.captures,
      JSON.stringify({
        schema: 3,
        items: [
          {
            id: "c1a2b3c4d",
            title: "T",
            context: "",
            decision: "d",
            consequences: "",
            scope: [],
            sources: [],
            state: "suggested",
            source: { sessionId: "s1" },
            createdAt: T0,
            updatedAt: T0,
          },
        ],
      }),
    );
    const [stored] = (await readCaptures(root)).items;
    expect(stored).toMatchObject({ kind: "decision", branch: "" });
  });

  it("reads the branch the session ran on, and stays empty outside git", async () => {
    const plain = await noGitDir();
    const gitEnv = { ...envFor(plain), HOME: plain, GIT_CONFIG_NOSYSTEM: "1" };
    expect(await currentBranch(plain, gitEnv)).toBe("");
    await run("git", ["-C", plain, "init", "-q", "-b", "feat/x"], { env: gitEnv });
    await run(
      "git",
      [
        "-C",
        plain,
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=T",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "first",
      ],
      { env: gitEnv },
    );
    expect(await currentBranch(plain, gitEnv)).toBe("feat/x");
    // A detached HEAD names no branch, so a candidate cannot be placed.
    await run("git", ["-C", plain, "checkout", "-q", "--detach"], { env: gitEnv });
    expect(await currentBranch(plain, gitEnv)).toBe("");
  });

  it("moves an old task list to the archive once, losing nothing", async () => {
    const paths = projectPaths(root);
    await mkdir(join(paths.captures, ".."), { recursive: true });
    const old = {
      schema: 2,
      items: [
        {
          id: "c1a2b3c4",
          text: "write the docs",
          state: "open",
          source: { sessionId: "s1" },
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    };
    const oldText = JSON.stringify(old);
    await writeFile(paths.captures, oldText);
    const warnings: string[] = [];
    expect(await readCaptures(root, (line) => warnings.push(line))).toEqual({
      schema: CAPTURES_SCHEMA,
      items: [],
    });
    const archive = join(paths.captures, "..", "captures-archive.json");
    expect(await readFile(archive, "utf8")).toBe(oldText);
    expect(warnings).toEqual([
      `Tasks became decision candidates; the old task list was moved to ${archive} (nothing was deleted)`,
    ]);
    // The next read finds the new store and says nothing.
    await readCaptures(root, (line) => warnings.push(line));
    expect(warnings).toHaveLength(1);
    // An old cogit writing its list again: a second archive, the first one kept.
    await writeFile(paths.captures, JSON.stringify({ ...old, schema: 1 }));
    await readCaptures(root);
    expect(await readFile(join(paths.captures, "..", "captures-archive-2.json"), "utf8")).toContain(
      '"schema":1',
    );
    expect(await readFile(archive, "utf8")).toBe(oldText);
  });

  it("replaces a corrupt file with an empty one and warns", async () => {
    const paths = projectPaths(root);
    await mkdir(join(paths.captures, ".."), { recursive: true });
    await writeFile(paths.captures, "{not json");
    const warnings: string[] = [];
    expect((await readCaptures(root, (line) => warnings.push(line))).items).toEqual([]);
    expect(warnings[0]).toContain("ignored a corrupt");
    expect(JSON.parse(await readFile(paths.captures, "utf8"))).toEqual({
      schema: CAPTURES_SCHEMA,
      items: [],
    });
  });
});

describe("listing candidates", () => {
  const item = (over: Partial<CaptureItem> & { id: string }): CaptureItem => ({
    title: "T",
    context: "",
    decision: "d",
    consequences: "",
    kind: "decision",
    branch: "",
    scope: [],
    sources: [],
    state: "suggested",
    source: { sessionId: "s1" },
    createdAt: T0,
    updatedAt: T0,
    ...over,
  });

  it("groups waiting and accepted candidates and leaves dismissed ones out", () => {
    const store: Captures = {
      schema: CAPTURES_SCHEMA,
      items: [
        item({ id: "c00000001", title: "Waiting", scope: ["src/**"] }),
        item({ id: "c00000002", title: "Kept", state: "accepted", adrFile: "docs/adr/0001-k.md" }),
        item({ id: "c00000003", title: "Gone", state: "dismissed" }),
        item({ id: "c00000004", title: "Bare" }),
      ],
    } as const;
    expect(
      formatCandidates(store, new Map([["s1", "Parser"]]), "2026-10-22T10:00:00.000Z"),
    ).toEqual([
      "To review",
      "  c00000001  Waiting  (Parser · 1 day ago)",
      "    scope: src/**",
      "  c00000004  Bare  (Parser · 1 day ago)",
      "Accepted",
      "  c00000002  Kept  (Parser · 1 day ago)",
      "    → docs/adr/0001-k.md",
    ]);
    expect(formatCandidates({ schema: CAPTURES_SCHEMA, items: [] })).toEqual([
      "No decision candidates.",
    ]);
  });
});

describe("the side model's pass", () => {
  let dir: string;
  let root: string;
  let io: FakeIo;
  let env: NodeJS.ProcessEnv;

  /**
   * A fake `claude` standing in for the side model: it proposes a decision only
   * when the session's messages talk about the database layer, the way a real
   * model should answer for a bug fix with nothing.
   */
  async function fakeClaude(): Promise<void> {
    const bin = join(dir, "bin");
    await writeFakeClaude(
      bin,
      `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", async () => {
  const fs = await import("node:fs");
  fs.writeFileSync(${JSON.stringify(join(dir, "prompt.txt"))}, input);
  const decided = input.includes("Move every query into src/db");
  const answer = { candidates: decided ? [${JSON.stringify(draft())}] : [] };
  process.stdout.write(JSON.stringify({ result: JSON.stringify(answer) }));
});
`,
    );
    env = { ...envFor(dir), PATH: pathWith(bin) };
    io = fakeIo(env);
  }

  beforeEach(async () => {
    dir = await tempDir();
    await fakeClaude();
    root = await project(dir, env);
    await configSet("captures", "true", fakeIo(env));
    for (const session of [decided(), bugfix(), chat()])
      await writeFile(projectPaths(root).session(session.sessionId), JSON.stringify(session));
  });

  it("proposes the session's lasting decision, and nothing for a bug fix", async () => {
    const result = await distillSession(root, sessionSource(decided()), { io, now: NOW });
    expect(result?.added).toHaveLength(1);
    expect(result?.added[0]).toMatchObject({
      title: "Only the repository layer reaches the database",
      scope: ["src/db/**"],
      sources: ["m1"],
      state: "suggested",
    });
    const fix = await distillSession(root, sessionSource(bugfix()), { io, now: NOW });
    expect(fix).toMatchObject({ candidates: [], added: [] });
    expect((await readCaptures(root)).items).toHaveLength(1);
  });

  it("puts existing ADRs, rules and dismissed candidates into the prompt as a veto", async () => {
    await mkdir(join(root, "docs", "adr"), { recursive: true });
    await writeFile(join(root, "docs", "adr", "0001-json.md"), "# 0001 Use JSON:API\n");
    await writeFile(
      join(root, "docs", "rules.md"),
      "# Rules\n\n- R1: Prices are stored in cents.\n",
    );
    const [gone] = await addCandidates(root, "s9", [draft({ title: "Tabs over spaces" })], NOW);
    await dismissCandidate(root, gone?.id as string, NOW);
    await distillSession(root, sessionSource(decided()), { io, dryRun: true });
    const prompt = await readFile(join(dir, "prompt.txt"), "utf8");
    expect(prompt).toContain("Existing ADRs (never propose these again):\n- Use JSON:API");
    expect(prompt).toContain(
      "Existing rules (never propose these again):\n- Prices are stored in cents.",
    );
    expect(prompt).toContain(
      "Dismissed by the user (never propose these again):\n- Tabs over spaces",
    );
  });

  it("calls no model for a session that touched nothing, or with the setting off", async () => {
    expect(await distillSession(root, sessionSource(chat()), { io })).toBeUndefined();
    await configSet("captures", "false", fakeIo(env));
    expect(await distillSession(root, sessionSource(decided()), { io })).toBeUndefined();
    await expect(distill({ dir: root, io })).rejects.toThrow("decision candidates are off");
  });

  it("runs by hand, with --dry-run, --session and --all", async () => {
    await distill({ dir: root, io, session: "s1", dryRun: true });
    expect(io.lines[0]).toBe('Session s1 "Database layer":');
    expect((await readCaptures(root)).items).toEqual([]);
    io.lines.length = 0;
    await distill({ dir: root, io, all: true, now: NOW });
    const said = io.lines.join("\n");
    expect(said).toContain("found 1 decision candidate in session s1");
    expect(said).toContain("no new candidate from session s2");
    expect(said).toContain("session s3 touched no file; nothing to look at");
    io.lines.length = 0;
    // The newest session by default; all three share a time, so one of them.
    await distill({ dir: root, io });
    expect(io.lines).toHaveLength(1);
  });

  it("says when a project has no session at all", async () => {
    const empty = join(dir, "empty");
    await mkdir(empty);
    await init(empty, { name: "empty", retention: "keep", language: "auto" }, fakeIo(env));
    await distill({ dir: empty, io });
    expect(io.lines).toContain("this project has no recorded session to look at");
  });

  it("skips a session whose lock is busy and warns when the pass fails", async () => {
    await withLock(
      projectPaths(root).lock("captures-s1"),
      async () => {
        expect(await distillAtClose(root, decided(), io)).toBeUndefined();
      },
      { timeoutMs: 0 },
    );
    expect(await distillAtClose(root, chat(), io)).toBeUndefined();
    // No `claude` on PATH: the failure lands in the warning, never in the close pass.
    const broken = fakeIo({ ...env, PATH: join(dir, "missing") });
    expect(await distillAtClose(root, decided(), broken)).toBeUndefined();
    expect(broken.warnings[0]).toContain("could not look for decision candidates");
  });

  it("lists, accepts and dismisses through cogit adr, and keeps cogit captures for a release", async () => {
    const [one, two, three] = await addCandidates(
      root,
      "s1",
      [draft(), draft({ title: "Second" }), draft({ title: "Third" })],
      NOW,
    );
    const program = createProgram(() => io, { launch: async () => true, server: async () => null });
    await program.parseAsync(["adr", "candidates", "-C", root, "--json"], { from: "user" });
    expect(JSON.parse(io.lines.join("\n")).items).toHaveLength(3);
    io.lines.length = 0;
    await program.parseAsync(["adr", "candidates", "-C", root], { from: "user" });
    expect(io.lines[0]).toBe("To review");
    io.lines.length = 0;

    await program.parseAsync(["adr", "accept", one?.id as string, "-C", root], { from: "user" });
    expect(io.lines).toEqual(["docs/adr/0001-only-the-repository-layer-reaches-the-database.md"]);
    await program.parseAsync(["adr", "dismiss", two?.id as string, "-C", root], { from: "user" });
    expect(io.lines[1]).toBe(`dismissed ${two?.id}: Second`);

    // The old name still works, with a warning pointing at the new one.
    io.lines.length = 0;
    await program.parseAsync(["captures", root], { from: "user" });
    expect(io.warnings.at(-1)).toContain("use `cogit adr candidates`");
    expect(io.lines.join("\n")).toContain("Accepted");
    await program.parseAsync(["captures", "accept", three?.id as string, "--dir", root], {
      from: "user",
    });
    expect(io.warnings.at(-1)).toContain(`use \`cogit adr accept ${three?.id}\``);
    expect((await loadAdrs(root)).map((adr) => adr.title)).toEqual([
      "Only the repository layer reaches the database",
      "Third",
    ]);
    const [four] = await addCandidates(root, "s1", [draft({ title: "Fourth" })], NOW);
    await program.parseAsync(["captures", "dismiss", four?.id as string, "--dir", root], {
      from: "user",
    });
    expect((await readCaptures(root)).items.find((row) => row.id === four?.id)?.state).toBe(
      "dismissed",
    );
    await program.parseAsync(
      ["captures", "distill", "--dry-run", "--dir", root, "--session", "s1"],
      {
        from: "user",
      },
    );
    expect(io.lines.join("\n")).toContain('Session s1 "Database layer"');
  });

  it("refuses captures done, an unknown id and a handled candidate as user errors", async () => {
    const quiet = createProgram(() => io)
      .exitOverride()
      .configureOutput({ writeErr: () => {} });
    for (const sub of quiet.commands) sub.exitOverride();
    await expect(
      quiet.parseAsync(["captures", "done", "c00000000", "--dir", root], { from: "user" }),
    ).rejects.toThrow("never closed");
    await expect(acceptCandidateCommand(root, "c00000000", io)).rejects.toThrow(
      "no decision candidate c00000000",
    );
    const [item] = await addCandidates(root, "s1", [draft()], NOW);
    await dismissCandidateCommand(root, item?.id as string, io);
    await expect(dismissCandidateCommand(root, item?.id as string, io)).rejects.toThrow(
      "was already dismissed",
    );
    await expect(candidates({ dir: join(dir, "nowhere"), io })).rejects.toThrow();
    // A failure that is not the user's passes through as it is: docs is a file here.
    const [blocked] = await addCandidates(root, "s1", [draft({ title: "Blocked" })], NOW);
    await writeFile(join(root, "docs"), "not a folder");
    await expect(acceptCandidateCommand(root, blocked?.id as string, io)).rejects.toMatchObject({
      code: expect.stringMatching(/^E/),
    });
  });

  it("is carried in the map's page model", async () => {
    await addCandidates(root, "s1", [draft()], NOW);
    const model = await buildProject({ dir: root, io, templateHtml: TEMPLATE, quiet: true });
    expect(model.captures?.map((row) => row.title)).toEqual([
      "Only the repository layer reaches the database",
    ]);
    expect(model.settings?.captures).toBe(true);
  });
});

describe("the session-end pass", () => {
  it("leaves a decision candidate after a session that changed code closes", async () => {
    const dir = await tempDir();
    const bin = join(dir, "bin");
    await writeFakeClaude(
      bin,
      `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const answer = input.includes("lasting architecture decisions")
    ? JSON.stringify({ candidates: [{ title: "Queries live in src/db", decision: "Only src/db talks to the database.", scope: ["src/db/**"], sources: ["m1"] }] })
    : JSON.stringify({
        threads: [{ name: "Work", messages: "m1-m2", from: null, asked: "a", outcome: "o", open: "" }],
        leftOff: "Done",
      });
  process.stdout.write(JSON.stringify({ result: answer }));
});
`,
    );
    const env = { ...envFor(dir), PATH: pathWith(bin) };
    const root = await project(dir, env);
    await configSet("captures", "true", fakeIo(env));
    const folder = join(envFor(dir).CLAUDE_CONFIG_DIR ?? "", "projects", "proj");
    await mkdir(folder, { recursive: true });
    const at = (m: number) => `2026-10-23T10:0${m}:00.000Z`;
    const typed = (m: number) => ({
      type: "user",
      timestamp: at(m),
      message: { role: "user", content: `message ${m}` },
    });
    await writeFile(
      join(folder, "s1.jsonl"),
      `${[1, 2].map((m) => JSON.stringify(typed(m))).join("\n")}\n`,
    );
    await sessionWrite({ dir: root, by: "side" }, fakeIo(env), async () =>
      JSON.stringify({
        sessionId: "s1",
        nodes: [1, 2].map((m) => ({
          id: `m${m}`,
          kind: "message",
          title: `T${m}`,
          parent: m === 1 ? null : `m${m - 1}`,
          ...(m === 1 ? { files: ["src/db/pool.ts"] } : {}),
        })),
      }),
    );

    await closeSession(root, "s1", fakeIo(env));
    const store = await readCaptures(root);
    expect(store.items).toHaveLength(1);
    expect(store.items[0]).toMatchObject({
      title: "Queries live in src/db",
      state: "suggested",
      scope: ["src/db/**"],
      source: { sessionId: "s1" },
    });
  });
});
