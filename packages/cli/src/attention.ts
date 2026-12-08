import { globToRegExp } from "./adr.js";
import { isTestFile, type Rule, type RuleTag } from "./rules.js";
import type { RuleTestStatus } from "./test-results.js";

/**
 * The pull request as layers (an onion): on top a short band of what asks to
 * be looked at, then the rules the branch changes or touches, then the ADRs
 * it falls under, then the thoughts and the commits. This module works out the
 * band and the rules layer from what git holds at the base and the head, so
 * `cogit pr` and the map's Pull request view read the same model.
 */

/** How a rule figures in the pull request. */
export type PrRuleChange = "added" | "changed" | "removed" | "touched";

/** A rule of the pull request's rules layer. */
export interface PrRule {
  id: string;
  /** The text at the head; for a removed rule, the text it had. */
  text: string;
  /** The text at the base when the branch changed it. */
  oldText?: string;
  source?: string;
  oldSource?: string;
  change: PrRuleChange;
  /** A test file tags the rule at the head. Always false for a removed rule. */
  tested: boolean;
  /**
   * What the test results say about the rule, present only when results were
   * read and are not older than the head. Never set on a removed rule.
   */
  testStatus?: RuleTestStatus;
  /** The branch's changed files that tag the rule, sorted. */
  files: string[];
  /**
   * The rule's source is one of the pull request's issues (`YEL-178`): this
   * issue asked for it. Only a label; the band and the rule's state ignore it.
   */
  forIssue?: boolean;
}

export type PrAttentionKind =
  | "rule-added"
  | "rule-changed"
  | "rule-removed"
  | "rule-test-failing"
  | "rule-untested"
  | "test-results-stale"
  | "adr"
  | "dependency"
  | "migration"
  | "unlinked";

/** One line of the band, pointing at the layer where it is explained. */
export interface PrAttention {
  kind: PrAttentionKind;
  text: string;
  /** The anchor of its place: `rule-R13`, `adr-0004`, `thought-<id>`, `commit-<short hash>`. */
  anchor: string;
  /** The file it is about, for dependencies and migrations. */
  file?: string;
}

/** The rules of the base and the head, compared by id: added, text changed, removed. */
export function diffRules(
  base: readonly Rule[],
  head: readonly Rule[],
): { added: Rule[]; changed: { before: Rule; after: Rule }[]; removed: Rule[] } {
  const first = (rules: readonly Rule[]) => {
    const map = new Map<string, Rule>();
    for (const rule of rules) if (!map.has(rule.id)) map.set(rule.id, rule);
    return map;
  };
  const before = first(base);
  const after = first(head);
  const added: Rule[] = [];
  const changed: { before: Rule; after: Rule }[] = [];
  for (const rule of after.values()) {
    const old = before.get(rule.id);
    if (old === undefined) added.push(rule);
    else if (old.text !== rule.text || old.source !== rule.source)
      changed.push({ before: old, after: rule });
  }
  const removed = [...before.values()].filter((rule) => !after.has(rule.id));
  return { added, changed, removed };
}

/**
 * The rules layer: what the branch adds, changes and removes in the rules
 * file, then the rules its changed files tag without changing them. Whether a
 * rule is tested is read from the head's tags, wherever they are.
 */
export function prRules(input: {
  base: readonly Rule[];
  head: readonly Rule[];
  /** Every tag at the head. */
  headTags: readonly RuleTag[];
  changedFiles: readonly string[];
  testGlobs: readonly string[];
  /** Each rule's status from fresh test results; absent when none were read. */
  testStatuses?: ReadonlyMap<string, RuleTestStatus>;
}): PrRule[] {
  const { added, changed, removed } = diffRules(input.base, input.head);
  const changedSet = new Set(input.changedFiles);
  const tested = new Set<string>();
  const touchedBy = new Map<string, Set<string>>();
  for (const tag of input.headTags) {
    const isTest = isTestFile(tag.file, input.testGlobs);
    for (const id of tag.ids) {
      if (isTest) tested.add(id);
      if (changedSet.has(tag.file))
        touchedBy.set(id, (touchedBy.get(id) ?? new Set()).add(tag.file));
    }
  }
  const filesOf = (id: string) => [...(touchedBy.get(id) ?? [])].sort();
  const statusOf = (id: string) =>
    input.testStatuses === undefined
      ? {}
      : { testStatus: input.testStatuses.get(id) ?? ("none" as const) };
  const sourceOf = (rule: Rule) => (rule.source === undefined ? {} : { source: rule.source });
  const out: PrRule[] = [];
  const listed = new Set<string>();
  // In the rules file's order, so the layer reads like the file.
  const changedById = new Map(changed.map((pair) => [pair.after.id, pair.before]));
  const addedIds = new Set(added.map((rule) => rule.id));
  for (const rule of [...added, ...changed.map((pair) => pair.after)].sort(
    (a, b) => a.line - b.line,
  )) {
    listed.add(rule.id);
    const old = changedById.get(rule.id);
    out.push({
      id: rule.id,
      text: rule.text,
      ...(old === undefined || old.text === rule.text ? {} : { oldText: old.text }),
      ...sourceOf(rule),
      ...(old !== undefined && old.source !== rule.source && old.source !== undefined
        ? { oldSource: old.source }
        : {}),
      change: addedIds.has(rule.id) ? "added" : "changed",
      tested: tested.has(rule.id),
      ...statusOf(rule.id),
      files: filesOf(rule.id),
    });
  }
  for (const rule of removed) {
    listed.add(rule.id);
    out.push({
      id: rule.id,
      text: rule.text,
      ...sourceOf(rule),
      change: "removed",
      tested: false,
      files: filesOf(rule.id),
    });
  }
  const seen = new Set<string>();
  for (const rule of input.head) {
    if (listed.has(rule.id) || seen.has(rule.id) || !touchedBy.has(rule.id)) continue;
    seen.add(rule.id);
    out.push({
      id: rule.id,
      text: rule.text,
      ...sourceOf(rule),
      change: "touched",
      tested: tested.has(rule.id),
      ...statusOf(rule.id),
      files: filesOf(rule.id),
    });
  }
  return out;
}

/* ------------------------------------------------------------------------ */
/* Dependencies and migrations.                                              */
/* ------------------------------------------------------------------------ */

/** The manifests whose new dependencies the band names, by file name. */
export function isManifest(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    name === "package.json" ||
    name === "composer.json" ||
    name === "pyproject.toml" ||
    name === "Cargo.toml" ||
    name === "go.mod" ||
    /^requirements.*\.txt$/.test(name)
  );
}

function jsonKeys(text: string, sections: readonly string[]): Set<string> {
  const data = JSON.parse(text) as Record<string, unknown>;
  if (data === null || typeof data !== "object" || Array.isArray(data))
    throw new Error("not an object");
  const names = new Set<string>();
  for (const section of sections) {
    const value = data[section];
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      for (const key of Object.keys(value)) names.add(key);
  }
  return names;
}

/** `requests>=2 ; python_version<"3.9"` → `requests`; normalised as pip compares names. */
function pythonName(spec: string): string | undefined {
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec);
  return match === null ? undefined : (match[1] as string).toLowerCase().replace(/[-_.]+/g, "-");
}

function requirementsNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (line === "" || line.startsWith("-") || line.includes("://")) continue;
    const name = pythonName(line);
    if (name !== undefined) names.add(name);
  }
  return names;
}

/** The quoted strings of a text, as TOML writes them. */
function quoted(text: string): string[] {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "");
}

/** TOML read by sections, no parser: `[section]` headers and the lines under them. */
function tomlSections(text: string): { name: string; lines: string[] }[] {
  const sections: { name: string; lines: string[] }[] = [{ name: "", lines: [] }];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
    if (header !== null)
      sections.push({ name: (header[1] as string).replace(/["']/g, ""), lines: [] });
    else (sections.at(-1) as { lines: string[] }).lines.push(line);
  }
  return sections;
}

/** The value of `key = [...]` in a section's lines, the array spanning lines. */
function tomlArray(lines: readonly string[], key: string): string | undefined {
  const text = lines.join("\n");
  const start = new RegExp(`^\\s*${key}\\s*=\\s*\\[`, "m").exec(text);
  if (start === null) return undefined;
  const from = start.index + start[0].length;
  const end = text.indexOf("]", from);
  return text.slice(from, end < 0 ? undefined : end);
}

/** The keys of `name = ...` lines in a section (dependency tables). */
function tomlKeys(lines: readonly string[]): string[] {
  const keys: string[] = [];
  for (const line of lines) {
    const match = /^\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*=/.exec(line);
    if (match !== null) keys.push(match[1] as string);
  }
  return keys;
}

function pyprojectNames(text: string): Set<string> {
  const names = new Set<string>();
  const add = (spec: string) => {
    const name = pythonName(spec);
    if (name !== undefined && name !== "python") names.add(name);
  };
  for (const section of tomlSections(text)) {
    if (section.name === "project") {
      for (const spec of quoted(tomlArray(section.lines, "dependencies") ?? "")) add(spec);
    } else if (
      section.name === "project.optional-dependencies" ||
      section.name === "dependency-groups"
    ) {
      for (const spec of quoted(section.lines.join("\n"))) add(spec);
    } else if (/^tool\.poetry\.(?:group\.[^.]+\.)?(?:dev-)?dependencies$/.test(section.name)) {
      for (const key of tomlKeys(section.lines)) add(key);
    }
  }
  return names;
}

function cargoNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const section of tomlSections(text)) {
    const table = /^(?:target\..+\.)?(?:dev-|build-)?dependencies$/.exec(section.name);
    if (table !== null) for (const key of tomlKeys(section.lines)) names.add(key);
    // `[dependencies.serde]`: the crate is in the header.
    const named = /(?:^|\.)(?:dev-|build-)?dependencies\.([^.]+)$/.exec(section.name);
    if (named !== null) names.add(named[1] as string);
  }
  return names;
}

function goModNames(text: string): Set<string> {
  const names = new Set<string>();
  let inBlock = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (inBlock) {
      if (line === ")") inBlock = false;
      else if (line !== "") names.add(line.split(/\s+/)[0] as string);
      continue;
    }
    if (/^require\s*\($/.test(line)) inBlock = true;
    else {
      const single = /^require\s+(\S+)/.exec(line);
      if (single !== null) names.add(single[1] as string);
    }
  }
  return names;
}

/**
 * The dependency names a manifest declares. Throws on a manifest it cannot
 * read (broken JSON); the caller then leaves the file out.
 */
export function dependencyNames(path: string, text: string): Set<string> {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name === "package.json") return jsonKeys(text, ["dependencies", "devDependencies"]);
  if (name === "composer.json") return jsonKeys(text, ["require", "require-dev"]);
  if (name === "pyproject.toml") return pyprojectNames(text);
  if (name === "Cargo.toml") return cargoNames(text);
  if (name === "go.mod") return goModNames(text);
  if (/^requirements.*\.txt$/.test(name)) return requirementsNames(text);
  return new Set();
}

/**
 * The dependencies the head's manifest has and the base's did not, sorted. A
 * manifest that is new at the head brings all of its dependencies; one that
 * cannot be read brings none, so a broken file never breaks the description.
 */
export function newDependencies(
  path: string,
  baseText: string | undefined,
  headText: string | undefined,
): string[] {
  if (headText === undefined) return [];
  try {
    const head = dependencyNames(path, headText);
    const base = baseText === undefined ? new Set<string>() : dependencyNames(path, baseText);
    return [...head].filter((name) => !base.has(name)).sort();
  } catch {
    return [];
  }
}

const MIGRATION_GLOBS = ["**/migrations/**", "**/migrate/**", "**/*.sql", "**/schema.*"];

/** A migration or schema file, by its path. */
export function isMigration(path: string): boolean {
  return MIGRATION_GLOBS.some((glob) => globToRegExp(glob).test(path));
}

/* ------------------------------------------------------------------------ */
/* The band.                                                                 */
/* ------------------------------------------------------------------------ */

/** The anchor of a rule's place in the rules layer. */
export function ruleAnchor(id: string): string {
  return `rule-${id}`;
}

export interface AttentionInput {
  rules: readonly PrRule[];
  adrs: readonly {
    id: string;
    changed: boolean;
    added?: boolean;
    removed?: boolean;
  }[];
  dependencies: readonly { name: string; file: string; anchor: string }[];
  migrations: readonly { file: string; anchor: string }[];
  unlinked: readonly { short: string; subject: string }[];
  /** The test results are older than the head, so no rule's status was read from them. */
  testResultsStale?: boolean;
}

/**
 * The band, in a fixed order: rules the branch changes, stale test results,
 * rules whose test fails, rules it adds or touches that no test checks, ADRs it adds or changes, new dependencies,
 * migrations, and commits no thought explains.
 */
export function buildAttention(input: AttentionInput): PrAttention[] {
  const out: PrAttention[] = [];
  for (const rule of input.rules) {
    const anchor = ruleAnchor(rule.id);
    if (rule.change === "added") out.push({ kind: "rule-added", text: `${rule.id} added`, anchor });
    if (rule.change === "changed")
      out.push({ kind: "rule-changed", text: `${rule.id} changed`, anchor });
    if (rule.change === "removed")
      out.push({ kind: "rule-removed", text: `${rule.id} removed`, anchor });
  }
  if (input.testResultsStale === true)
    out.push({
      kind: "test-results-stale",
      text: "test results are older than the head",
      anchor: "layer-rules",
    });
  for (const rule of input.rules)
    if (rule.change !== "removed" && rule.testStatus === "failing")
      out.push({
        kind: "rule-test-failing",
        text: `${rule.id}'s test is failing`,
        anchor: ruleAnchor(rule.id),
      });
  for (const rule of input.rules)
    if (
      rule.change !== "removed" &&
      !rule.tested &&
      rule.testStatus !== "passing" &&
      rule.testStatus !== "failing"
    )
      out.push({
        kind: "rule-untested",
        text: `${rule.id} has no test`,
        anchor: ruleAnchor(rule.id),
      });
  for (const adr of input.adrs) {
    if (!adr.changed) continue;
    const what = adr.removed === true ? "removed" : adr.added === true ? "added" : "changed";
    out.push({ kind: "adr", text: `ADR ${adr.id} ${what}`, anchor: `adr-${adr.id}` });
  }
  for (const dep of input.dependencies)
    out.push({
      kind: "dependency",
      text: `new dependency: ${dep.name}`,
      anchor: dep.anchor,
      file: dep.file,
    });
  for (const migration of input.migrations)
    out.push({
      kind: "migration",
      text: `migration: ${migration.file}`,
      anchor: migration.anchor,
      file: migration.file,
    });
  for (const commit of input.unlinked)
    out.push({
      kind: "unlinked",
      text: `commit ${commit.short} has no thought`,
      anchor: `commit-${commit.short}`,
    });
  return out;
}
