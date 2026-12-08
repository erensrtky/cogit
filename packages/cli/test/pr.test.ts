import { execFile } from "node:child_process";
import { access, chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { configSet } from "../src/commands/config.js";
import { init } from "../src/commands/init.js";
import { shortHash } from "../src/commands/log.js";
import {
  branchPullRequest,
  buildPrModel,
  copyToClipboard,
  formatPr,
  type PrModel,
  parsePrCommits,
  pr,
  renderPr,
  resolvePrBase,
} from "../src/commands/pr.js";
import { createProgram } from "../src/program.js";
import type { Session } from "../src/schema/session.js";
import { appendConversationTurns } from "../src/store/conversations.js";
import { projectPaths } from "../src/store/paths.js";
import type { ViewNode } from "../src/view/model.js";
import { envFor, type FakeIo, fakeIo, noGitProject, T0, tempDir } from "./helpers.js";

const run = promisify(execFile);

/** The thought behind the parser work, and another one of the same session. */
const A = "h111111111111";
const D = "h444444444444";
/** A trailer value the record does not hold. */
const C = "h333333333333";
const SECRET = "the user's private words that must never reach a public PR";

function session(): Session {
  return {
    schema: 1,
    sessionId: "s1",
    agent: "claude-code",
    title: "Ship the parser",
    startedAt: "2026-10-20T09:00:00.000Z",
    updatedAt: "2026-10-20T10:00:00.000Z",
    status: {
      goal: "Ship the parser without losing data",
      done: [],
      pending: [],
      next: "",
    },
    nodes: [
      {
        id: A,
        parent: null,
        kind: "message",
        title: "Start the parser",
        summary: "Shipped the parser.",
        at: "2026-10-20T09:00:00.000Z",
        decidedBy: "user",
        why: "The old loop ate one line.",
        alternatives: [{ option: "Keep the loop", why: "It loses data." }],
        agentDecisions: [
          {
            title: "Kept the parser",
            why: "It works.",
            alternatives: [{ option: "Rewrite", why: "Too slow." }],
          },
        ],
      },
      {
        id: D,
        parent: A,
        kind: "message",
        title: "Share the token",
        at: "2026-10-20T10:00:00.000Z",
      },
    ],
  };
}

async function findExecutable(name: string): Promise<string> {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    const path = join(dir, name);
    if (
      await access(path).then(
        () => true,
        () => false,
      )
    )
      return path;
  }
  throw new Error(`no ${name} on PATH`);
}

describe("cogit pr (Story 10.1)", () => {
  let dir: string;
  let root: string;
  let env: NodeJS.ProcessEnv;
  let io: FakeIo;
  let commitHashes: string[];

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
    commitHashes.push(await git("rev-parse", "HEAD"));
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
    commitHashes = [];

    await run("git", ["-C", root, "init", "-q", "-b", "master"], { env });
    await git("config", "user.email", "t@example.com");
    await git("config", "user.name", "Tester");
    await writeFile(join(root, "base.txt"), "base\n");
    await git("add", "base.txt");
    await git("commit", "-q", "-m", "base");
    // A PR branch: main stays at the base commit while the work lands on master.
    await git("branch", "main");
    await init(
      root,
      { name: "proj", git: "share", retention: "keep", language: "auto" },
      fakeIo(env),
    );
    await writeFile(projectPaths(root).session("s1"), JSON.stringify(session()));
    // The stored conversation is readable but its text must never reach the PR.
    await appendConversationTurns(root, "s1", [
      {
        id: "m1",
        uuid: "u1",
        hash: A,
        at: "2026-10-20T09:00:00.000Z",
        text: SECRET,
        replies: [],
        tools: { commands: 0, files: [], other: 0 },
      },
    ]);

    await commit({ "src/one.ts": "one\n" }, "feat(parser): read the first token", A);
    await commit({ "src/two.ts": "two\n" }, "refactor(parser): share the token", D);
    await commit({ "src/three.ts": "three\n" }, "fix(parser): stop the loop eating a line", A);
    await commit({ "docs.md": "docs\n" }, "docs: describe the parser", C);
    await commit({ "notes.txt": "notes\n" }, "chore: tidy notes");
  });

  it("lists a squashed commit under every thought it names, once per session", async () => {
    const before = await pr({ dir: root, io });
    await writeFile(join(root, "squashed.txt"), "squashed\n");
    await git("add", "squashed.txt");
    await git(
      "commit",
      "-q",
      "-m",
      "feat: squash the branch",
      "-m",
      `    one\n\n    Thought: ${A}\n\n    two\n\n    Thought: ${D}`,
    );

    const model = await pr({ dir: root, io });
    for (const id of [A, D]) {
      const thought = model.thoughts.find((entry) => entry.id === id);
      expect(thought?.commits.map((entry) => entry.subject)).toContain("feat: squash the branch");
    }
    expect(model.sessions[0]?.commitCount).toBe((before.sessions[0]?.commitCount ?? 0) + 1);
    expect(model.unlinked.map((entry) => entry.subject)).not.toContain("feat: squash the branch");
  });

  it("finds the thoughts when the record was written after the commits", async () => {
    // The session-end pass writes the record minutes after the talk and its commits.
    const late = {
      ...session(),
      startedAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2099-01-01T00:05:00.000Z",
    };
    await writeFile(projectPaths(root).session("s1"), JSON.stringify(late));
    const model = await pr({ dir: root, io });
    expect(model.thoughts.map((thought) => thought.id)).toEqual([A, D]);
    expect(model.sessions[0]?.startedAt).toBe("2026-10-20T09:00:00.000Z");
    expect(model.sessions[0]?.updatedAt).toBe("2026-10-20T10:00:00.000Z");
  });

  it("shows the decisions up the thread that led to a plain commit message", async () => {
    const node = (id: string, parent: string | null, title: string, extra = {}) => ({
      id,
      parent,
      kind: "message" as const,
      title,
      at: "2026-10-20T09:00:00.000Z",
      ...extra,
    });
    const thread = {
      ...session(),
      nodes: [
        node("h500000000001", null, "Pick the format", { why: "An older choice." }),
        node("h500000000002", "h500000000001", "Ship the format", { commits: ["abc1234"] }),
        node("h500000000003", "h500000000002", "One command, not a list", {
          why: "Long lists go unread.",
          alternatives: [{ option: "A step list", why: "Nobody reads it." }],
        }),
        node("h500000000004", "h500000000003", "Looks good"),
        node("h500000000005", "h500000000004", "Commit it", { decidedBy: "user" }),
      ],
    };
    await writeFile(projectPaths(root).session("s1"), JSON.stringify(thread));
    await commit({ "readme.md": "usage\n" }, "docs: usage", "h500000000005");

    const model = await pr({ dir: root, io });
    const thought = model.thoughts.find((entry) => entry.id === "h500000000005");
    // The approval says nothing; the earlier commit's message ends the walk.
    expect(thought?.ledHere.map((step) => step.title)).toEqual(["One command, not a list"]);
    const text = io.lines.join("\n");
    expect(text).toContain("Led here:\n- m3 One command, not a list — Long lists go unread.");
    expect(text).toContain("  - considered and rejected: A step list — Nobody reads it.");
    expect(text).not.toContain("Pick the format");

    // Without the earlier commit the walk ends before the root, the session's goal.
    thread.nodes[1] = node("h500000000002", "h500000000001", "Talk about the format");
    // A thought that weighed options itself needs no walk.
    thread.nodes[4] = node("h500000000005", "h500000000004", "Commit it", {
      alternatives: [{ option: "Wait", why: "Nothing to wait for." }],
    });
    await writeFile(projectPaths(root).session("s1"), JSON.stringify(thread));
    await commit({ "other.md": "other\n" }, "docs: other", "h500000000003");
    const again = await pr({ dir: root, io });
    expect(again.thoughts.find((entry) => entry.id === "h500000000005")?.ledHere).toEqual([]);
    expect(again.thoughts.find((entry) => entry.id === "h500000000003")?.ledHere).toEqual([]);
  });

  it("groups the branch's commits by thought, in commit order", async () => {
    const model = await pr({ dir: root, io });
    expect(model.base.ref).toBe("main");
    expect(model.thoughts.map((thought) => thought.id)).toEqual([A, D]);
    expect(model.thoughts[0]?.commits.map((entry) => entry.subject)).toEqual([
      "feat(parser): read the first token",
      "fix(parser): stop the loop eating a line",
    ]);
    expect(model.thoughts[1]?.commits.map((entry) => entry.subject)).toEqual([
      "refactor(parser): share the token",
    ]);
    expect(model.thoughts[0]?.commits[1]?.files).toEqual(["src/three.ts"]);
    expect(model.unlinked.map((entry) => entry.subject)).toEqual([
      "docs: describe the parser",
      "chore: tidy notes",
    ]);
    expect(model.unlinked[0]?.thought).toBe(C);
    expect(model.unlinked[1]?.thought).toBeUndefined();
    expect(model.sessions[0]).toMatchObject({
      from: "m1",
      to: "m2",
      thoughtCount: 2,
      commitCount: 3,
    });

    const text = io.lines.join("\n");
    expect(text).toContain("## Goal");
    expect(text).toContain("- Ship the parser without losing data — Ship the parser (s1)");
    expect(text).toContain("## Sessions");
    expect(text).toContain("· m1–m2 ·");
    expect(text).toContain("`cogit log --session <id>`");
    expect(text).toContain(`### \`${shortHash(A)}\` s1:m1 — Start the parser`);
    expect(text).toContain("Shipped the parser.");
    expect(text).toContain("- Why: The old loop ate one line.");
    expect(text).toContain("- Decided by: user");
    expect(text).toContain("- considered and rejected: Keep the loop — It loses data.");
    expect(text).toContain("- agent decision: Kept the parser — It works.");
    expect(text).toContain("  - considered and rejected: Rewrite — Too slow.");
    expect(text).toContain("- `src/three.ts`");
    expect(text).toContain(
      `- <a id="commit-${commitHashes[3]?.slice(0, 7)}"></a>\`${commitHashes[3]?.slice(0, 7)}\` docs: describe the parser — thought \`${C}\` not recorded yet`,
    );
    expect(text).toContain("## Dig deeper");
    expect(text).toContain("a reviewer with cogit in their clone");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("Conversation:");
  });

  it("gives the map's Pull request view what cogit pr prints for the branch", async () => {
    const view = await branchPullRequest(root, [session()], env);
    expect(view?.branch).toBe("master");
    expect(view?.base).toBe("main");
    expect(view?.model.thoughts[0]?.id).toBe(A);
    await pr({ dir: root, io });
    expect(view?.markdown).toBe(io.lines.join("\n"));

    // On the branch pull requests merge into, there is nothing to merge.
    await git("checkout", "-q", "main");
    const onBase = await branchPullRequest(root, [session()], env);
    expect(onBase?.branch).toBe("main");
    expect(onBase?.model.thoughts).toEqual([]);
    expect(onBase?.model.unlinked).toEqual([]);

    const outside = await tempDir();
    expect(await branchPullRequest(outside, [], env)).toBeUndefined();
    // A record it cannot read leaves the view out instead of failing the map.
    const broken = { ...session(), nodes: null } as unknown as Session;
    expect(await branchPullRequest(root, [broken], env)).toBeUndefined();
    // A repository with no commit yet, and one with no branch to merge into.
    const fresh = join(await tempDir(), "fresh");
    await mkdir(fresh);
    await run("git", ["-C", fresh, "init", "-q", "-b", "dev"], { env });
    expect(await branchPullRequest(fresh, [], env)).toBeUndefined();
    await writeFile(join(fresh, "a.txt"), "a\n");
    await run("git", ["-C", fresh, "add", "a.txt"], { env });
    await run(
      "git",
      [
        "-C",
        fresh,
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=T",
        "commit",
        "-q",
        "-m",
        "a",
      ],
      { env },
    );
    expect(await branchPullRequest(fresh, [], env)).toBeUndefined();
  });

  it("reads the issue from the branch and Refs trailers only with issueKeys set", async () => {
    await git("checkout", "-q", "-b", "yel-178-kurallar");
    await commit(
      { "docs/rules.md": "- R1: Read the issue id only when asked (YEL-178)\n" },
      "docs: rule",
    );
    await git(
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "fix: decode UTF-8",
      "-m",
      "Refs: YEL-200, UTF-8",
    );
    const before = await pr({ dir: root, io: fakeIo(env), json: true });
    expect(before.issues).toBeUndefined();
    expect(before.rules[0]?.forIssue).toBeUndefined();

    await configSet("issueKeys", "yel", fakeIo(env));
    const quiet = fakeIo(env);
    const model = await pr({ dir: root, io: quiet });
    expect(model.issues).toEqual(["YEL-178", "YEL-200"]);
    expect(model.rules[0]).toMatchObject({ id: "R1", source: "YEL-178", forIssue: true });
    // Kept out of the description by default; the rule still names its source.
    expect(quiet.lines.join("\n")).not.toContain("**Issue:**");
    expect(quiet.lines.join("\n")).toContain("· YEL-178 · this issue");
    const view = await branchPullRequest(root, [session()], env);
    expect(view?.model.issues).toEqual(["YEL-178", "YEL-200"]);
    expect(view?.markdown).toBe(quiet.lines.join("\n"));

    await configSet("issueKeysInPr", "true", fakeIo(env));
    const shown = fakeIo(env);
    await pr({ dir: root, io: shown });
    expect(shown.lines[0]).toBe("**Issue:** YEL-178, YEL-200");
  });

  it("prints the same content as JSON for other tools", async () => {
    const model = await pr({ dir: root, io, json: true });
    expect(model.thoughts[0]?.id).toBe(A);
    const data = JSON.parse(io.lines.at(-1) ?? "");
    expect(data.base.ref).toBe("main");
    expect(data.thoughts[0]).toMatchObject({
      id: A,
      shortId: shortHash(A),
      label: "m1",
      sessionId: "s1",
    });
    expect(data.thoughts[0].commits[1].files).toEqual(["src/three.ts"]);
    expect(data.unlinked[0].thought).toBe(C);
    expect(data.rendered).toEqual({ dropped: [], truncated: false });
    expect(io.lines.join("\n")).not.toContain(SECRET);
  });

  it("resolves the upstream's merge base before main", async () => {
    const base = await git("rev-parse", "HEAD~5");
    await git("branch", "--set-upstream-to=main");
    const resolved = await resolvePrBase(root, undefined, env);
    expect(resolved).toEqual({ ref: "main", commit: base });
    const model = await pr({ dir: root, io });
    expect(model.base.ref).toBe("main");
    expect(model.thoughts).toHaveLength(2);
    // Stacked on another local branch: the title names that branch.
    await git("branch", "stack-base", "HEAD~3");
    await git("branch", "--set-upstream-to=stack-base");
    expect(await resolvePrBase(root, undefined, env)).toEqual({
      ref: "stack-base",
      commit: await git("rev-parse", "HEAD~3"),
    });
  });

  it("keeps describing the whole branch once it is pushed with -u", async () => {
    // `git push -u origin master`: the branch now tracks its own remote copy.
    const head = await git("rev-parse", "HEAD");
    await git("remote", "add", "origin", join(dir, "remote.git"));
    await git("update-ref", "refs/remotes/origin/master", head);
    await git("config", "branch.master.remote", "origin");
    await git("config", "branch.master.merge", "refs/heads/master");
    expect((await resolvePrBase(root, undefined, env)).ref).toBe("main");
    expect((await pr({ dir: root, io })).thoughts).toHaveLength(2);

    // The remote's default branch wins over a local main that may lag behind.
    const base = await git("rev-parse", "HEAD~5");
    await git("update-ref", "refs/remotes/origin/main", base);
    await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await git("branch", "-f", "main", "HEAD~1");
    expect(await resolvePrBase(root, undefined, env)).toEqual({ ref: "origin/main", commit: base });

    // Once merged, a new branch from the default branch has nothing to describe yet.
    await git("update-ref", "refs/remotes/origin/main", head);
    await git("checkout", "-q", "-b", "next");
    expect((await pr({ dir: root, io })).thoughts).toHaveLength(0);
  });

  it("falls back to main, takes an explicit base, and reports an unknown one", async () => {
    expect((await resolvePrBase(root, undefined, env)).ref).toBe("main");
    const explicit = await pr({ dir: root, base: "HEAD~2", io });
    expect(explicit.base.ref).toBe("HEAD~2");
    expect(explicit.unlinked.map((entry) => entry.subject)).toEqual([
      "docs: describe the parser",
      "chore: tidy notes",
    ]);
    await expect(pr({ dir: root, base: "nope", io })).rejects.toThrow(/unknown base "nope"/);
  });

  it("describes a linked worktree's branch from the main checkout's record", async () => {
    // The worktree sits outside the project, as runners like start-project's factory place it.
    const wt = join(dir, "outside", "k1");
    await git("worktree", "add", "-q", "-b", "factory/k1", wt, "main");
    await writeFile(join(wt, "wt.txt"), "wt\n");
    await run("git", ["-C", wt, "add", "wt.txt"], { env });
    await run(
      "git",
      ["-C", wt, "commit", "-q", "-m", "feat: work in the worktree", "-m", `Thought: ${A}`],
      {
        env,
      },
    );
    const head = (await run("git", ["-C", wt, "rev-parse", "HEAD"], { env })).stdout.trim();

    const model = await pr({ dir: wt, base: "main", io });
    expect(model.head).toBe(head);
    expect(model.thoughts.map((thought) => thought.id)).toEqual([A]);
    expect(model.thoughts[0]?.commits.map((entry) => entry.subject)).toEqual([
      "feat: work in the worktree",
    ]);
  });

  it("says plainly when no base can be found", async () => {
    await git("branch", "-D", "main");
    await git("branch", "-M", "trunk");
    await expect(pr({ dir: root, io })).rejects.toThrow(/cannot find a base/);
  });

  it("says when HEAD has no commits yet, or the directory is not a git repository", async () => {
    const empty = join(dir, "empty");
    await mkdir(empty);
    await run("git", ["-C", empty, "init", "-q"], { env });
    await init(
      empty,
      { name: "empty", git: "share", retention: "keep", language: "auto" },
      fakeIo(env),
    );
    await expect(pr({ dir: empty, io })).rejects.toThrow(/HEAD has no commits yet/);

    const plain = await noGitProject(env);
    await expect(pr({ dir: plain, io })).rejects.toThrow(/not in a git repository/);
  });

  it("keeps its sections and says so when the branch has no commits", async () => {
    const model = await pr({ dir: root, base: "HEAD", io });
    expect(model.thoughts).toEqual([]);
    const text = io.lines.join("\n");
    expect(text).toContain("_No session goal was recorded._");
    expect(text).toContain("_No recorded session is behind these commits._");
    expect(text).toContain("_No recorded thought is behind these commits._");
    expect(text).toContain("_None: every commit carries a recorded thought._");
  });

  it("switches the record policy sentence for the ignore policy", async () => {
    await writeFile(join(root, ".gitignore"), "# cogit\n/.cogit/\n");
    const model = await pr({ dir: root, io });
    expect(model.policy).toBe("ignore");
    expect(io.lines.join("\n")).toContain("resolve only on the author's machine");
  });

  it("drops the file lists first, then the summaries, and says what was left out", () => {
    const model: PrModel = {
      base: { ref: "main", commit: "0".repeat(40) },
      head: "1".repeat(40),
      policy: "share",
      attention: [],
      rules: [],
      goals: [{ text: "A goal", sessionId: "s1", sessionTitle: "Session" }],
      sessions: [
        {
          sessionId: "s1",
          shortId: "s1",
          title: "Session",
          startedAt: T0,
          updatedAt: T0,
          from: "m1",
          to: "m1",
          thoughtCount: 1,
          commitCount: 1,
        },
      ],
      thoughts: [
        {
          id: A,
          shortId: shortHash(A),
          label: "m1",
          sessionId: "s1",
          shortSessionId: "s1",
          sessionTitle: "Session",
          title: "A thought",
          summary: "A summary that is dropped last.",
          alternatives: [],
          agentDecisions: [],
          ledHere: [],
          commits: [
            {
              full: "2".repeat(40),
              short: "2222222",
              at: T0,
              subject: "feat: a change",
              files: ["src/a-very-long-file-name.ts", "src/another-long-file-name.ts"],
            },
          ],
        },
      ],
      unlinked: [],
    };

    const full = renderPr(model, 1_000_000);
    expect(full.dropped).toEqual([]);
    // Read in every time zone: the session's times are UTC and say so.
    const utc = new Date(T0).toISOString().slice(0, 16).replace("T", " ");
    expect(full.text).toContain(`${utc} → ${utc} UTC`);
    expect(full.text).toContain("src/a-very-long-file-name.ts");
    expect(full.text).toContain("A summary that is dropped last.");

    const withoutFiles = formatPr(model, {
      includeFiles: false,
      includeSummaries: true,
      includeShapes: true,
      dropped: ["files"],
    });
    const filesDropped = renderPr(model, withoutFiles.length);
    expect(filesDropped.dropped).toEqual(["files"]);
    expect(filesDropped.text).not.toContain("src/a-very-long-file-name.ts");
    expect(filesDropped.text).toContain("A summary that is dropped last.");
    expect(filesDropped.text).toContain("Left out to stay under the size cap: file lists.");

    const withoutBoth = formatPr(model, {
      includeFiles: false,
      includeSummaries: false,
      includeShapes: true,
      dropped: ["files", "summaries"],
    });
    const summariesDropped = renderPr(model, withoutBoth.length);
    expect(summariesDropped.dropped).toEqual(["files", "summaries"]);
    expect(summariesDropped.text).not.toContain("A summary that is dropped last.");
    expect(summariesDropped.text).toContain("file lists and summaries");

    const truncated = renderPr(model, 80);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text.length).toBeLessThanOrEqual(80);

    const capped = renderPr(model, 200);
    expect(capped.truncated).toBe(true);
    expect(capped.text.length).toBeLessThanOrEqual(200);
    expect(capped.text).toContain("Truncated to fit the size cap");
  });

  it("carries a message's Shape into the description, and drops it after the summaries", () => {
    // Long enough that dropping the file list and the summary is not enough.
    const diagram = `flowchart TD\n${Array.from({ length: 20 }, (_, i) => `  A${i} --> B${i}`).join("\n")}`;
    const message = {
      id: A,
      label: "m1",
      kind: "message",
      title: "A thought",
      parent: null,
      summary: "A summary.",
      shape: { tools: [{ kind: "mermaid", text: diagram }], commits: [] },
    } as unknown as ViewNode;
    const session: Session = {
      schema: 1,
      sessionId: "s1",
      agent: "claude-code",
      title: "Session",
      startedAt: T0,
      updatedAt: T0,
      status: { goal: "", done: [], pending: [], next: "" },
      nodes: [],
    };
    const model = buildPrModel({
      base: { ref: "main", commit: "0".repeat(40) },
      head: "1".repeat(40),
      policy: "share",
      sessions: [{ session, messages: [message], turns: null }],
      commits: [
        {
          full: "2".repeat(40),
          short: "2222222",
          at: T0,
          subject: "feat: x",
          thoughts: [A],
          files: [],
        },
      ],
    });
    expect(model.thoughts[0]?.shape).toEqual([{ kind: "mermaid", text: diagram }]);
    const full = renderPr(model, 1_000_000);
    expect(full.text).toContain(`Shape:\n\n\`\`\`mermaid\n${diagram}\n\`\`\``);

    const lean = formatPr(model, {
      includeFiles: false,
      includeSummaries: false,
      includeShapes: false,
      dropped: ["files", "summaries", "shapes"],
    });
    const dropped = renderPr(model, lean.length);
    expect(dropped.dropped).toEqual(["files", "summaries", "shapes"]);
    expect(dropped.text).not.toContain("```mermaid");
    expect(dropped.text).toContain("file lists, summaries and Shape diagrams");
  });

  it("runs through the CLI", async () => {
    const cliIo = fakeIo(env);
    const program = createProgram(() => cliIo);
    await program.parseAsync(["pr", "-C", root], { from: "user" });
    expect(cliIo.lines.join("\n")).toContain("## Goal");
    expect(cliIo.lines.join("\n")).toContain("Session");
  });

  // The stand-in wl-copy is a shell script, which Windows cannot start.
  it.skipIf(process.platform === "win32")(
    "copies with the first clipboard tool that exists",
    async () => {
      const bin = join(dir, "bin");
      const empty = join(dir, "empty-bin");
      await mkdir(bin);
      await mkdir(empty);
      const out = join(dir, "clipboard.txt");
      const wlCopy = join(bin, "wl-copy");
      await writeFile(wlCopy, `#!/bin/sh\ncat > "${out}"\n`);
      await chmod(wlCopy, 0o755);

      expect(await copyToClipboard("hello", { ...env, PATH: `${bin}:${env.PATH}` })).toBe(true);
      expect(await readFile(out, "utf8")).toBe("hello");
      expect(await copyToClipboard("hello", { ...env, PATH: empty })).toBe(false);
    },
  );

  // The stand-in wl-copy is a shell script, which Windows cannot start.
  it.skipIf(process.platform === "win32")(
    "copies through pr and warns plainly when there is no clipboard tool",
    async () => {
      const bin = join(dir, "bin");
      await mkdir(bin);
      const out = join(dir, "clipboard.txt");
      const wlCopy = join(bin, "wl-copy");
      await writeFile(wlCopy, `#!/bin/sh\ncat > "${out}"\n`);
      await chmod(wlCopy, 0o755);

      const copied = fakeIo({ ...env, PATH: `${bin}:${env.PATH}` });
      await pr({ dir: root, io: copied, copy: true });
      expect(await readFile(out, "utf8")).toContain("## Goal");
      expect(copied.warnings).toEqual([]);

      const gitOnly = join(dir, "git-only");
      await mkdir(gitOnly);
      await symlink(await findExecutable("git"), join(gitOnly, "git"));
      const bare = fakeIo({ ...env, PATH: gitOnly });
      await pr({ dir: root, io: bare, copy: true });
      expect(bare.warnings.join("\n")).toContain("no clipboard tool found");
    },
  );

  it("parses only well-formed commit lines", () => {
    const line = ["a".repeat(40), "aaaaaaa", T0, "a@example.com", "feat: a"].join("\0");
    const emptyShort = ["b".repeat(40), "", T0, "", "feat: b"].join("\0");
    const noEmail = ["c".repeat(40), "ccccccc", T0, "", "feat: c"].join("\0");
    expect(parsePrCommits(`not a commit\n${line}\n${emptyShort}\n${noEmail}`)).toEqual([
      {
        full: "a".repeat(40),
        short: "aaaaaaa",
        at: T0,
        subject: "feat: a",
        authorEmail: "a@example.com",
      },
      { full: "c".repeat(40), short: "ccccccc", at: T0, subject: "feat: c" },
    ]);
  });

  it("tells a teammate's missing thought from one's own not yet recorded", () => {
    const commit = (n: string, authorEmail: string) => ({
      full: n.repeat(40),
      short: n.repeat(7),
      at: T0,
      subject: `feat: ${n}`,
      authorEmail,
      thoughts: ["h123456789ab"],
      files: [],
    });
    const model = buildPrModel({
      base: { ref: "main", commit: "0".repeat(40) },
      head: "f".repeat(40),
      policy: "share",
      userEmail: "Me@Example.com",
      sessions: [],
      commits: [commit("a", "me@example.com"), commit("b", "fork@example.com")],
    });
    expect(model.unlinked.map((entry) => entry.others)).toEqual([undefined, true]);
    const text = renderPr(model, 1_000_000).text;
    expect(text).toContain("`aaaaaaa` feat: a — thought `h123456789ab` not recorded yet");
    expect(text).toContain(
      "`bbbbbbb` feat: b — thought `h123456789ab` is not in this clone's record: its author has not pushed it yet, or it came from a fork",
    );
  });
});
