// Codex reads a plugin skill as plain text: it fills in no `${CLAUDE_…}` variable and runs no
// `!` line. Measured on Codex 0.167 (2026-11-12): its agent shell has CODEX_THREAD_ID but no
// PLUGIN_ROOT or CLAUDE_* variable, and the plugin lives at
// `$CODEX_HOME/plugins/cache/cogit/cogit/<version>`. So the build writes Codex's copy of each
// skill from Claude Code's, with those turned into what a Codex shell has.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The cogit CLI in a Codex install of `version`, as a POSIX shell spells it. */
export function codexCli(version) {
  return `\${CODEX_HOME:-$HOME/.codex}/plugins/cache/cogit/cogit/${version}/dist/cli.js`;
}

/** Replaces `from` once or more in `text`; throws when it is not there, so a skill edit cannot slip by. */
function swap(text, from, to) {
  if (!text.includes(from)) throw new Error(`codex skill: "${from}" is no longer in SKILL.md`);
  return text.split(from).join(to);
}

/**
 * What each skill says that only Claude Code understands, beyond the plugin path and project
 * directory every skill uses. Each swap must still be in its own skill's text.
 */
const SWAPS = {
  record: [
    ['`sessionId`: always `"${CLAUDE_SESSION_ID}"`.', "`sessionId`: always the record's `sessionId`."],
    ["with the Write tool (no heredoc or `echo`)", "with your file editing tool (no heredoc or `echo`)"],
    ['"${CLAUDE_SESSION_ID}"', '"$CODEX_THREAD_ID"'],
  ],
  adr: [],
};

/** Codex's copy of the skill `name` (a folder under skills/), from Claude Code's text. */
export function codexSkill(text, version, name = "record") {
  const cli = codexCli(version);
  let out = text;
  // Claude Code's permission rule; Codex has none for skills.
  out = out.replace(/^allowed-tools:.*\n/m, () => "");
  if (out === text) throw new Error("codex skill: no allowed-tools line in SKILL.md");
  // Claude Code runs these before the model reads the skill; in Codex the model runs them.
  const shows = [...out.matchAll(/^!`(.+)`$/gm)];
  if (shows.length === 0) throw new Error("codex skill: no `!` command line in SKILL.md");
  for (const show of shows) {
    out = out.replace(
      show[0],
      () => `Run this first and read its output:\n\n\`\`\`sh\n${show[1]}\n\`\`\``,
    );
  }
  for (const [from, to] of SWAPS[name] ?? []) out = swap(out, from, to);
  out = swap(out, '"${CLAUDE_PLUGIN_ROOT}/dist/cli.js"', `"${cli}"`);
  if (out.includes('-C "${CLAUDE_PROJECT_DIR}"')) out = swap(out, '-C "${CLAUDE_PROJECT_DIR}"', "-C .");
  const heading = /^# .+\n/m.exec(out);
  if (heading === null) throw new Error("codex skill: no `# ` heading in SKILL.md");
  out = out.replace(
    heading[0],
    () =>
      `${heading[0]}\n` +
      `The cogit CLI is \`${cli}\`. On a shell without \`\${…:-…}\`: this file is ` +
      `\`<plugin>/dist/codex-skills/${name}/SKILL.md\` and the CLI is \`<plugin>/dist/cli.js\`. ` +
      "Run the commands from the session's working directory.\n",
  );
  const left = /\$\{CLAUDE_[A-Z_]+\}/.exec(out);
  if (left !== null) throw new Error(`codex skill: ${left[0]} left in the text`);
  return out;
}

/** Writes `dist/codex-skills/<name>/SKILL.md` for every skill, for the version in package.json. */
export function run(pkg = join(dirname(fileURLToPath(import.meta.url)), "../packages/cli")) {
  const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  const targets = [];
  for (const name of readdirSync(join(pkg, "skills")).sort()) {
    const sourcePath = join(pkg, "skills", name, "SKILL.md");
    if (!existsSync(sourcePath)) continue;
    const target = join(pkg, "dist/codex-skills", name, "SKILL.md");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, codexSkill(readFileSync(sourcePath, "utf8"), version, name));
    targets.push(target);
  }
  return targets;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) run();
