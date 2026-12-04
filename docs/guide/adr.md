# Architecture decisions (ADRs)

Some decisions outlive the conversation that made them: "only the repository layer talks to
the database", "responses follow JSON:API". Many projects keep these as architecture decision
records (ADRs) in the repository. cogit reads them and shows them next to the code they
cover, so a line is not undone without knowing the decision it lives under. cogit never
writes, edits or checks an ADR.

A repository without ADRs sees no change: `why` and `pr` print exactly what they did before.

## Where and what cogit reads

ADRs are Markdown files whose name starts with their number (`0003-repository-layer.md`) in
`docs/adr`, `docs/decisions` or `doc/adr`. Three formats are read:

- **start-project**: `# 0003 Title`, then `- Status:`, `- Scope:` and `- Supersedes:` lines
  (`Durum`, `Kapsam`, `Yerine` work too).
- **MADR**: YAML front matter with `status:` (and optionally `scope:`).
- **Nygard**: a `## Status` section.

The status is `proposed`, `accepted` or `superseded`. No status counts as `proposed`;
`deprecated` and `rejected` count as `superseded`, since they bind nothing anymore.

The scope is a comma-separated list of globs relative to the repository's top: `**` spans
directories, `*` and `?` stay within one, and a plain path covers everything under it. An ADR
without a scope is context only and is linked to no file.

A broken ADR never breaks a command: what can be read is used, the rest takes its default.

## In `cogit why`

Under the thoughts behind a file or line, the ADRs whose scope covers it:

```
Decisions covering this file:
  ADR 0001 Only the repository layer reaches the database — docs/adr/0001-db.md
  ADR 0004 Pool size is fixed (proposed) — docs/adr/0004-pool.md
```

Proposed ones are marked; superseded ones are left out.

## In `cogit pr`

A `## Decisions this PR falls under` section after the thoughts lists the ADRs whose scope
covers a changed file, with those files. An ADR the branch changes is listed as "changed in
this PR" whatever its scope says, and one it deletes as "removed in this PR". `cogit pr --json`
carries the same list in an `adrs` field, present only when there is something to list.

## `cogit adr`

Lists every ADR with its number, status, title, file and scope, and the thought behind it: the
message named by the `Thought:` trailer of the commit that first added the file.

```
cogit adr
cogit adr --json
```

`--json` prints `{ "version": 1, "adrs": [...] }`; each entry has `id`, `file`, `title`,
`status`, `scope`, `supersedes`, `format` (`start-project`, `madr` or `nygard`) and `origin`
(`messageId`, `label`, `sessionId`, `title`, or `null` when no recorded thought is behind the
first commit).
