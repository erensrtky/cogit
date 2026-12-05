import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  type Adr,
  type AdrDraft,
  adrFormatText,
  adrSlug,
  formatFor,
  lintAdr,
  loadAdrs,
  parseAdr,
  parseDraftBody,
  renderAdr,
  writeAdr,
} from "../src/adr.js";
import { adrLint, adrNew, draftFrom } from "../src/commands/adr.js";
import { createProgram } from "../src/program.js";
import { envFor, fakeIo, noGitDir, tempDir } from "./helpers.js";

const run = promisify(execFile);
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "adr");

const draft = (over: Partial<AdrDraft> = {}): AdrDraft => ({
  title: "Only the repository layer reaches the database",
  scope: ["src/db/**", "src/**/repo.ts"],
  supersedes: [],
  context: "Queries were spread over the handlers.",
  decision: "Only `src/db` talks to the database.",
  consequences: "A new query means a new repository function.",
  check: "",
  ...over,
});

async function repo(): Promise<string> {
  const root = await tempDir();
  await run("git", ["init", "-q", root]);
  return root;
}

describe("writing an ADR", () => {
  it("writes the default format so the reader gets every field back", async () => {
    const root = await repo();
    const written = await writeAdr(root, draft({ supersedes: ["0001"] }), "2026-12-05");
    expect(written).toEqual({
      file: "docs/adr/0001-only-the-repository-layer-reaches-the-database.md",
      number: "0001",
      format: "start-project",
    });
    const text = await readFile(join(root, written.file), "utf8");
    expect(text.startsWith("# 0001 Only the repository layer reaches the database\n")).toBe(true);
    expect(text).toContain("- Status: proposed\n- Scope: `src/db/**`, `src/**/repo.ts`\n");
    expect(text).toContain("## Decision\n\nOnly `src/db` talks to the database.\n");
    expect(parseAdr(text, written.file)).toEqual({
      id: "0001",
      file: written.file,
      title: "Only the repository layer reaches the database",
      status: "proposed",
      scope: ["src/db/**", "src/**/repo.ts"],
      supersedes: ["0001"],
      format: "start-project",
    });
    expect(lintAdr(text, written.file, [], ["src/db/pool.ts"]).errors).toEqual([]);
  });

  it("numbers after the largest one, gaps and all, and never twice", async () => {
    const root = await repo();
    await mkdir(join(root, "docs", "adr"), { recursive: true });
    await writeFile(join(root, "docs", "adr", "0002-a.md"), "# 0002 A\n- Status: accepted\n");
    await writeFile(join(root, "docs", "adr", "0007-b.md"), "# 0007 B\n- Status: accepted\n");
    const one = await writeAdr(root, draft({ title: "Next" }), "2026-12-05");
    expect(one.file).toBe("docs/adr/0008-next.md");
    // Same title at once: a name clash and a number clash both resolve.
    const many = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        writeAdr(root, draft({ title: i % 2 === 0 ? "Same" : `Other ${i}` }), "2026-12-05"),
      ),
    );
    const numbers = many.map((w) => w.number);
    expect(new Set(numbers).size).toBe(6);
    const names = (await readdir(join(root, "docs", "adr"))).map((n) => n.slice(0, 4));
    expect(new Set(names).size).toBe(names.length);
  });

  it("follows the repository's ADR directory and format", async () => {
    const madr = await repo();
    await mkdir(join(madr, "docs", "decisions"), { recursive: true });
    await copyFile(join(FIXTURES, "0002-madr.md"), join(madr, "docs", "decisions", "0002-madr.md"));
    const written = await writeAdr(madr, draft(), "2026-12-05");
    expect(written).toMatchObject({ file: expect.stringMatching(/^docs\/decisions\/0003-/) });
    expect(written.format).toBe("madr");
    const text = await readFile(join(madr, written.file), "utf8");
    expect(text).toMatch(/^---\nstatus: proposed\ndate: 2026-12-05\n/);
    expect(text).toContain('scope: ["src/db/**", "src/**/repo.ts"]');
    expect(text).toContain("## Decision Outcome\n");
    expect(parseAdr(text, written.file)).toMatchObject({
      title: "Only the repository layer reaches the database",
      status: "proposed",
      scope: ["src/db/**", "src/**/repo.ts"],
      format: "madr",
    });

    const nygard = await repo();
    await mkdir(join(nygard, "doc", "adr"), { recursive: true });
    await copyFile(join(FIXTURES, "0003-nygard.md"), join(nygard, "doc", "adr", "0001-n.md"));
    const n = await writeAdr(nygard, draft({ supersedes: ["1"] }), "2026-12-05");
    const ntext = await readFile(join(nygard, n.file), "utf8");
    expect(n.file).toMatch(/^doc\/adr\/0002-/);
    expect(ntext.startsWith("# 2. Only the repository layer")).toBe(true);
    expect(parseAdr(ntext, n.file)).toMatchObject({
      status: "proposed",
      scope: ["src/db/**", "src/**/repo.ts"],
      supersedes: ["1"],
      format: "nygard",
    });

    // An empty directory that exists is used before docs/adr is made.
    const empty = await repo();
    await mkdir(join(empty, "doc", "adr"), { recursive: true });
    expect((await writeAdr(empty, draft(), "2026-12-05")).file).toMatch(/^doc\/adr\/0001-/);
  });

  it("goes with the majority format, the newest file breaking a tie", () => {
    const adr = (id: string, format: "madr" | "nygard" | "start-project") =>
      ({
        id,
        file: `docs/adr/${id}.md`,
        title: "",
        status: "accepted",
        scope: [],
        supersedes: [],
        format,
      }) satisfies Adr as Adr;
    expect(formatFor([])).toBe("start-project");
    expect(formatFor([adr("1", "madr"), adr("2", "madr"), adr("3", "nygard")])).toBe("madr");
    expect(formatFor([adr("1", "madr"), adr("2", "nygard")])).toBe("nygard");
    expect(formatFor([adr("2", "nygard"), adr("1", "madr")])).toBe("nygard");
  });

  it("reads the sections of a piped body, keeping text under no known heading", () => {
    expect(
      parseDraftBody(
        "## Bağlam\nwhy\n## Karar\nwhat\n## Sonuçlar\ncost\n## Kontrol\n```sh\ntrue\n```\n",
      ),
    ).toEqual({
      context: "why",
      decision: "what",
      consequences: "cost",
      check: "```sh\ntrue\n```",
    });
    expect(parseDraftBody("just the decision\n")).toEqual({
      context: "",
      decision: "just the decision",
      consequences: "",
      check: "",
    });
    expect(parseDraftBody("intro\n## Decision\nwhat\n## Notes\nmore\n")).toEqual({
      context: "intro\n\n### notes\n\nmore",
      decision: "what",
      consequences: "",
      check: "",
    });
    expect(parseDraftBody("")).toEqual({ context: "", decision: "", consequences: "", check: "" });
  });

  it("writes a Check section only when there is one", () => {
    const text = renderAdr("start-project", "0004", draft({ check: "```sh\ntrue\n```" }), "x");
    expect(text).toContain("## Check\n\n```sh\ntrue\n```\n");
    expect(renderAdr("start-project", "0004", draft({ scope: [] }), "x")).not.toMatch(
      /Scope|Check/,
    );
  });

  it("makes file names from any title", () => {
    expect(adrSlug("Çok güzel karar: İstanbul'da ışık")).toBe("cok-guzel-karar-istanbul-da-isik");
    expect(adrSlug("!!!")).toBe("decision");
    expect(adrSlug("a".repeat(30) + " " + "b".repeat(30))).toBe("a".repeat(30));
  });

  it("prints the format with the names the writer uses", () => {
    const text = adrFormatText();
    expect(text).toContain("- Status: proposed");
    expect(text).toContain("## Decision");
    expect(text).toContain("cogit never runs it");
  });
});

describe("linting an ADR", () => {
  const others = [
    {
      id: "0003",
      file: "docs/adr/0003-x.md",
      title: "X",
      status: "accepted",
      scope: [],
      supersedes: [],
      format: "start-project",
    },
  ] satisfies Adr[] as Adr[];

  it("fails on a missing title, status or decision, and on a taken number", () => {
    const result = lintAdr("Some text\n## Context\nwhy\n", "docs/adr/0003-y.md", others, []);
    expect(result.errors).toEqual([
      "no title (`# NNNN Decision`)",
      "no status (`- Status: proposed`)",
      "no decision: the `## Decision` section is missing or empty",
      "number 0003 is taken by docs/adr/0003-x.md",
    ]);
  });

  it("fails on a bad file name, an unknown status and a Check without a block", () => {
    const text = "# 1 X\n- Status: maybe\n## Decision\nY\n## Check\nrun it\n";
    expect(lintAdr(text, "docs/adr/x.md", [], []).errors).toEqual([
      "file name is not NNNN-short-name.md: x.md",
      "unknown status: maybe (proposed | accepted | superseded)",
      "a `## Check` section without a ```sh block",
    ]);
  });

  it("warns, without failing, on a scope that matches no file", () => {
    const text = "# 0004 X\n- Status: proposed\n- Scope: `src/**`, `gone/**`\n## Decision\nY\n";
    const result = lintAdr(text, "docs/adr/0004-x.md", others, ["src/a.ts"]);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual(["scope gone/** matches no file in the repository"]);
  });
});

describe("cogit adr new, lint and format", () => {
  it("writes from a piped body and lints the result through the program", async () => {
    const root = await repo();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "a.ts"), "x\n");
    await run("git", ["-C", root, "add", "-A"]);
    const io = fakeIo(envFor(root));
    const body = "## Context\nwhy\n## Decision\nwhat\n## Consequences\ncost\n";
    await createProgram(() => io, { stdin: async () => body }).parseAsync(
      ["adr", "new", "Keep it", "--scope", "src/**, `lib/**`", "--supersedes", "ADR-2", "-C", root],
      { from: "user" },
    );
    expect(io.lines).toEqual(["docs/adr/0001-keep-it.md"]);
    const [adr] = await loadAdrs(root);
    expect(adr).toMatchObject({
      scope: ["src/**", "lib/**"],
      supersedes: ["2"],
      status: "proposed",
    });

    const codes: number[] = [];
    const lint = fakeIo(envFor(root));
    await createProgram(() => lint, { exitCode: (c) => codes.push(c) }).parseAsync(
      ["adr", "lint", "docs/adr/0001-keep-it.md", "-C", root],
      { from: "user" },
    );
    expect(lint.lines).toEqual([
      "⚠ scope lib/** matches no file in the repository",
      "✓ Keep it (proposed): the format is valid",
    ]);
    expect(codes).toEqual([]);

    // No body: empty sections, which lint then rejects with exit code 1.
    const empty = fakeIo(envFor(root));
    await adrNew({ dir: root, io: empty, title: "Empty" });
    const failed = fakeIo(envFor(root));
    await createProgram(() => failed, { exitCode: (c) => codes.push(c) }).parseAsync(
      ["adr", "lint", join(root, "docs/adr/0002-empty.md")],
      { from: "user" },
    );
    expect(failed.lines).toEqual(["✗ no decision: the `## Decision` section is missing or empty"]);
    expect(codes).toEqual([1]);

    const format = fakeIo(envFor(root));
    await createProgram(() => format).parseAsync(["adr", "format"], { from: "user" });
    expect(format.lines.join("\n")).toBe(adrFormatText());
  });

  it("refuses an empty title and a file it cannot read", async () => {
    expect(() => draftFrom("  ", undefined, undefined, undefined)).toThrow(/needs a title/);
    const root = await repo();
    const io = fakeIo(envFor(root));
    await expect(
      createProgram(() => io)
        .exitOverride()
        .configureOutput({ writeErr: () => {} })
        .parseAsync(["adr", "lint", "missing.md", "-C", root], { from: "user" }),
    ).rejects.toThrow(/cannot read missing.md/);
  });
});

describe("cogit adr outside the usual path", () => {
  it("reports a folder it cannot write to", async () => {
    const root = await repo();
    await mkdir(join(root, "docs", "adr"), { recursive: true });
    await chmod(join(root, "docs", "adr"), 0o555);
    // chmod cannot lock a folder for root or on Windows, so ask the file system.
    const locked = await writeFile(join(root, "docs", "adr", "probe"), "").then(
      () => false,
      () => true,
    );
    if (locked) {
      await expect(writeAdr(root, draft(), "2026-12-05")).rejects.toMatchObject({
        code: "EACCES",
      });
    }
    await chmod(join(root, "docs", "adr"), 0o755);
  });

  it("lints outside git, with no files to match the scope against", async () => {
    const dir = await noGitDir();
    await mkdir(join(dir, "docs", "adr"), { recursive: true });
    await writeFile(
      join(dir, "docs", "adr", "0001-x.md"),
      "# 0001 X\n- Status: proposed\n- Scope: `src/**`\n## Decision\nY\n",
    );
    const io = fakeIo(envFor(dir));
    const result = await adrLint({ dir, io, file: "docs/adr/0001-x.md" });
    expect(result.warnings).toEqual(["scope src/** matches no file in the repository"]);
  });

  it("reads no body from a terminal and sets the process's exit code itself", async () => {
    const root = await repo();
    const io = fakeIo(envFor(root));
    const tty = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      await createProgram(() => io).parseAsync(["adr", "new", "Typed", "-C", root], {
        from: "user",
      });
    } finally {
      process.stdin.isTTY = tty;
    }
    expect(io.lines).toEqual(["docs/adr/0001-typed.md"]);
    const before = process.exitCode;
    try {
      await createProgram(() => fakeIo(envFor(root))).parseAsync(
        ["adr", "lint", "docs/adr/0001-typed.md", "-C", root],
        { from: "user" },
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
    }
  });
});
