import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { readSkillAllowed } from "../src/agents/claude/settings.js";
import { createProgram } from "../src/program.js";
import { globalPaths } from "../src/store/paths.js";
import { loadConfig, loadProject, loadSession } from "../src/store/stores.js";
import { envFor, type FakeIo, fakeIo, noGitDir, noGitProject, T0, tempDir } from "./helpers.js";

let dir: string;
let root: string;
let io: FakeIo;
let interactive: boolean[];
let launched: string[];
let serverUrl: string | null = null;
let stdin = "";

beforeEach(async () => {
  dir = await tempDir();
  root = join(dir, "proj");
  await mkdir(root);
  io = fakeIo(envFor(dir));
  interactive = [];
  launched = [];
  serverUrl = null;
});

async function cli(...args: string[]): Promise<string> {
  let err = "";
  const program = createProgram(
    (i) => {
      interactive.push(i);
      return io;
    },
    {
      launch: async (file) => {
        launched.push(file);
        return true;
      },
      server: async () => serverUrl,
      stdin: async () => stdin,
    },
  );
  program.exitOverride().configureOutput({ writeErr: (s) => (err += s), writeOut: () => {} });
  for (const c of program.commands)
    c.exitOverride().configureOutput({ writeErr: (s) => (err += s) });
  for (const c of program.commands.flatMap((c) => c.commands)) {
    c.exitOverride().configureOutput({ writeErr: (s) => (err += s) });
  }
  try {
    await program.parseAsync(args, { from: "user" });
  } catch (e) {
    if (!err) throw e;
  }
  return err;
}

describe("commands through the CLI", () => {
  it("init --yes runs non-interactively with options", async () => {
    await cli("init", root, "--yes", "--name", "P", "--retention", "keep", "--language", "auto");
    expect(interactive).toEqual([false]);
    expect(await loadProject(root)).toMatchObject({ ok: true, data: { name: "P" } });
  });

  it("init --yes leaves the skill permission alone; --allow-skill adds it", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    expect(await readSkillAllowed(io.env)).toBe(false);
    await cli("init", root, "--allow-skill");
    expect(await readSkillAllowed(io.env)).toBe(true);
  });

  it("still accepts the retired --graph and --no-graph, asks nothing about them and hides them", async () => {
    expect(await cli("init", root, "--yes", "--retention", "keep", "--graph")).toBe("");
    expect(await cli("init", root, "--yes", "--retention", "keep", "--no-graph")).toBe("");
    expect(io.asked.filter((question) => /graph/i.test(question))).toEqual([]);
    expect(io.lines.filter((line) => /graph/i.test(line))).toEqual([]);
    const init = createProgram().commands.find((c) => c.name() === "init");
    expect(init?.helpInformation()).not.toMatch(/graph/);
  });

  it("rejects a bad --retention value", async () => {
    expect(await cli("init", root, "--retention", "0")).toMatch(/days \(>= 1\) or keep/);
    expect(await cli("init", root, "--yes", "--retention", "90", "--language", "auto")).toBe("");
  });

  it("runs config get/set", async () => {
    await cli("config", "set", "updateEveryTurns", "7");
    expect((await loadConfig(io.env)).updateEveryTurns).toBe(7);
    await cli("config", "get", "updateEveryTurns");
    expect(io.lines.at(-1)).toBe("7");
  });

  it("runs why from the CLI", async () => {
    const run = promisify(execFile);
    const git = async (...args: string[]): Promise<string> =>
      (await run("git", ["-C", root, ...args])).stdout;
    await git("init", "-q");
    await cli("init", root, "--yes", "--retention", "keep");
    await git("config", "user.email", "t@example.com");
    await git("config", "user.name", "Tester");
    await writeFile(join(root, "a.txt"), "one\n");
    await git("add", "a.txt");
    await git("commit", "-q", "-m", "feat: add a", "-m", "Thought: h111111111111");
    const record = {
      schema: 1,
      sessionId: "s1",
      agent: "claude-code",
      title: "CLI session",
      startedAt: T0,
      updatedAt: T0,
      status: { goal: "", done: [], pending: [], next: "" },
      nodes: [
        {
          id: "h111111111111",
          parent: null,
          kind: "message",
          title: "Add a",
          at: T0,
          alternatives: [{ option: "Keep the loop", why: "It loses data." }],
        },
      ],
    };
    await writeFile(join(root, ".cogit", "sessions", "s1.json"), JSON.stringify(record));
    await cli("why", "a.txt", "-C", root);
    expect(io.lines.join("\n")).toContain("not: Keep the loop — It loses data.");
  });

  it("show names every thought of a squashed commit", async () => {
    const run = promisify(execFile);
    const git = async (...args: string[]): Promise<string> =>
      (await run("git", ["-C", root, ...args])).stdout;
    await git("init", "-q");
    await cli("init", root, "--yes", "--retention", "keep");
    await git("config", "user.email", "t@example.com");
    await git("config", "user.name", "Tester");
    await git(
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "feat: squashed",
      "-m",
      "    Thought: h111111111111\n\n    Thought: h222222222222",
    );
    const message = (id: string, title: string) => ({
      id,
      parent: null,
      kind: "message",
      title,
      at: T0,
    });
    const record = {
      schema: 1,
      sessionId: "s1",
      agent: "claude-code",
      title: "CLI session",
      startedAt: T0,
      updatedAt: T0,
      status: { goal: "", done: [], pending: [], next: "" },
      nodes: [message("h111111111111", "One"), message("h222222222222", "Two")],
    };
    await writeFile(join(root, ".cogit", "sessions", "s1.json"), JSON.stringify(record));
    const short = (await git("rev-parse", "--short=7", "HEAD")).trim();
    expect(await cli("show", short, "-C", root)).toContain("comes from several thoughts");
    expect(io.lines.join("\n")).toContain("h222222222222");
  });

  it("runs config hint-off and hint-on", async () => {
    await cli("config", "hint-off", root);
    expect(io.lines.at(-1)).toBe(`Setup hint off in ${root}`);
    expect((await loadConfig(io.env)).setupHintOff).toEqual([root]);
    await cli("config", "hint-on", "--all");
    expect(io.lines.at(-1)).toBe("Setup hint on in every project");
    expect((await loadConfig(io.env)).setupHintOff).toEqual([]);
  });

  it("runs backfill --tail and refuses backfill without it", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    expect(await cli("backfill", "s1")).toMatch(/--tail/);
    expect(await cli("backfill", "s1", "--tail", "-C", root)).toBe("");
    expect(io.lines.at(-1)).toBe("session s1 has nothing left to record");
  });

  it("runs session write from a file", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    const f = join(dir, "s.json");
    await writeFile(f, '{"sessionId":"s1"}');
    await cli("session", "write", "-C", root, "-f", f);
    expect(io.lines.at(-1)).toBe("Saved session s1 (0 nodes)");
  });

  it("runs the hidden migrate command", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    await cli("migrate", root);
    expect(io.lines.at(-1)).toBe(
      "Migrated 0 session(s); 0 skipped (already migrated or unmappable).",
    );
  });

  it("runs session show for the skill, with --full for the long output", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    await cli("session", "show", "s1", "-C", root);
    expect(JSON.parse(io.lines.at(-1) ?? "")).toMatchObject({ initialized: true, session: null });
    await cli("session", "show", "s1", "--full", "-C", root);
    expect(JSON.parse(io.lines.at(-1) ?? "")).toMatchObject({ initialized: true, session: null });
  });

  it("marks a session write as a side run and rejects an unknown writer (Story 12.1)", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    const file = join(dir, "write.json");
    await writeFile(
      file,
      JSON.stringify({
        sessionId: "s1",
        nodes: [{ id: "m1", kind: "message", parent: null, title: "One" }],
      }),
    );
    await cli("session", "write", "-C", root, "--file", file, "--by", "side");
    const loaded = await loadSession(root, "s1");
    expect(loaded.found && loaded.ok ? loaded.data.lastRecordedBy : undefined).toBe("side");
    const err = await cli("session", "write", "-C", root, "--by", "robot");
    expect(err).toContain('--by must be "agent" or "side"');
  });

  it("runs a hook from stdin and prints its output", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    await cli("config", "set", "updateEveryTurns", "1");
    await cli("config", "set", "recorder", "agent");
    stdin = JSON.stringify({ session_id: "s1", cwd: root });
    await cli("hook", "stop");
    expect(JSON.parse(io.lines.at(-1) ?? "")).toHaveProperty("hookSpecificOutput");
  });

  it("builds the map through the CLI", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    await cli("build", root);
    expect(io.lines.at(-1)).toMatch(/^Wrote .*map\.html$/);
    expect(existsSync(join(root, ".cogit", "map.html"))).toBe(true);
  });

  it("open builds then launches the map, and the panel without a directory", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    await cli("open", root);
    expect(launched).toEqual([join(root, ".cogit", "map.html")]);
    expect(io.lines.at(-1)).toMatch(/^Opened .*map\.html$/);
    expect(interactive).toEqual([false, false]);
    await cli("open");
    expect(launched).toHaveLength(2);
    expect(launched.at(-1)).toBe(globalPaths(io.env).panel);
    expect(io.lines.at(-1)).toMatch(/^Opened .*panel\.html$/);
  });

  it("open uses the local server when one is running", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    serverUrl = "http://127.0.0.1:4747";
    await cli("open", root);
    expect(launched.at(-1)).toBe(`http://127.0.0.1:4747/map?dir=${encodeURIComponent(root)}`);
  });

  it("serve refuses an invalid port and reports a taken one", async () => {
    expect(await cli("serve", "--port", "0")).toMatch(/invalid port: 0/);
    const taken = createNetServer();
    await new Promise<void>((done) => taken.listen(0, "127.0.0.1", done));
    const port = (taken.address() as AddressInfo).port;
    try {
      expect(await cli("serve", "--port", String(port))).toMatch(
        /could not start the map server: .*EADDRINUSE/,
      );
    } finally {
      await new Promise<void>((done) => taken.close(() => done()));
    }
  });

  it("prunes projects whose directory is gone, honouring --dry-run", async () => {
    await cli("init", root, "--yes", "--retention", "keep");
    const gone = join(dir, "gone");
    await mkdir(gone);
    await cli("init", gone, "--yes", "--retention", "keep");
    await rm(gone, { recursive: true });

    // A Windows path's backslashes are regex syntax.
    const path = gone.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    await cli("config", "prune", "--dry-run");
    expect(io.lines.at(-1)).toMatch(new RegExp(`^Would remove .+ \\(${path}\\)$`));
    await cli("config", "prune");
    expect(io.lines.at(-1)).toMatch(new RegExp(`^Removed .+ \\(${path}\\)$`));
  });

  it("runs the git hooks through the CLI", async () => {
    const run = promisify(execFile);
    const git = async (...args: string[]): Promise<string> =>
      (await run("git", ["-C", root, ...args])).stdout;
    await git("init", "-q");
    await git("config", "user.email", "t@example.com");
    await git("config", "user.name", "Tester");
    await writeFile(join(root, "a.txt"), "one\n");
    await git("add", "a.txt");
    await git("commit", "-q", "-m", "feat: base");

    await cli(
      "init",
      root,
      "--yes",
      "--git",
      "share",
      "--name",
      "P",
      "--retention",
      "keep",
      "--language",
      "auto",
    );
    expect(await readFile(join(root, ".git", "hooks", "pre-push"), "utf8")).toContain(
      "cogit hook pre-push",
    );
    await cli("hooks", "install", root);
    expect(io.lines.at(-1)).toBe("The cogit hook blocks are already current.");

    const session = {
      schema: 1,
      sessionId: "s1",
      agent: "claude-code",
      title: "CLI session",
      startedAt: T0,
      updatedAt: T0,
      status: { goal: "", done: [], pending: [], next: "" },
      nodes: [],
    };
    await mkdir(join(root, ".cogit", "sessions"), { recursive: true });
    await writeFile(join(root, ".cogit", "sessions", "s1.json"), JSON.stringify(session));
    await writeFile(join(root, ".cogit", "HEAD"), JSON.stringify({ sessionId: "s1", at: T0 }));
    await writeFile(join(root, "a.txt"), "two\n");
    await git("add", "a.txt");
    // A block a past version left behind stays quiet and stages nothing.
    await git("add", "a.txt");
    await cli("hook", "pre-commit", "--dir", root);
    expect(await git("diff", "--cached", "--name-only")).not.toContain(".cogit/sessions");
    // No remote to send to: the hook is silent.
    await cli("hook", "pre-push", "--dir", root, "origin", "nowhere");
    await cli("record-sync", "send", "-C", root);
    await cli("record-sync", "download", "-C", root);
    expect(await cli("record-sync", "elsewhere", "-C", root)).toMatch(/unknown record-sync action/);
    await cli("config", "git", "share", root);
    expect(io.lines.at(-1)).toBe("Git policy for P: share");
    expect(await cli("config", "git", "commit", root)).toMatch(/invalid git policy/);
    await cli("prune", "--older-than", "1y", "--dry-run", "-C", root);
    expect(io.lines.at(-1)).toBe("No sessions older than 1y.");
    // Outside any project the read command reports it, after looking all the way up.
    expect(await cli("log", await noGitDir())).toMatch(/not initialized/);
  });

  it("refuses init and config git outside a git repository", async () => {
    const outside = await noGitDir();
    expect(await cli("init", outside, "--yes")).toMatch(/not in a git repository.*git init/);
    const plain = await noGitProject(envFor(dir));
    expect(await cli("config", "git", "share", plain)).toMatch(/not in a git repository/);
  });

  it("prints user errors as one line", async () => {
    expect(await cli("config", "get", "nope")).toMatch(/^error: unknown key "nope"/);
  });

  it("lets unexpected errors through", async () => {
    await writeFile(join(dir, "home"), "file");
    await expect(cli("config", "set", "language", "x")).rejects.toThrow(/ENOTDIR|EEXIST/);
  });
});
