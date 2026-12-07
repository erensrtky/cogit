# Architecture decisions (ADRs)

Some decisions outlive the conversation that made them: "only the repository layer talks to
the database", "responses follow JSON:API". Many projects keep these as architecture decision
records (ADRs) in the repository. cogit reads them and shows them next to the code they
cover, so a line is not undone without knowing the decision it lives under. cogit can also
write a new ADR for you, but only ever as `proposed`: moving it to `accepted`, editing it
later and committing it stay with you.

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

## Writing an ADR

You do not need to know the format. Ask the agent to "record this as a decision" or "write an
ADR": the `cogit:adr` skill (in the Claude Code and Codex plugins) picks the lasting decisions
from the conversation, shows you a draft and, once you say yes, writes it with `cogit adr new`.
It never commits.

The commands behind it:

```
cogit adr format
cogit adr new "Only the repository layer reaches the database" --scope "src/db/**,src/**/repo.ts" <<'EOF'
## Context
Queries were spread over the handlers.
## Decision
Only src/db talks to the database.
## Consequences
A new query means a new repository function.
EOF
cogit adr lint docs/adr/0003-only-the-repository-layer-reaches-the-database.md
```

- `adr format` prints the format and its rules; skills and agents read them from here.
- `adr new "<title>"` writes the next number as `proposed` and prints the file's path. The
  sections come on stdin (`## Context`, `## Decision`, `## Consequences`, optionally
  `## Check`); without them it writes empty sections. `--scope` takes comma-separated globs,
  `--supersedes` the numbers it replaces (the old ADR's status is yours to change). It writes
  into the repository's ADR folder (`docs/adr`, `docs/decisions` or `doc/adr`; `docs/adr` is
  created when there is none) and in the format most of its ADRs use, so a MADR repository
  gets MADR. Without ADRs the format is start-project's, with English names. Two calls at once
  never get the same number.
- `adr lint <file>` exits 1 when the title, the status or the decision is missing, the
  status is unknown, the file name is not `NNNN-name.md` or the number is taken. A scope glob
  that matches no file in the repository is a warning. cogit never runs the `## Check`
  command; that is your test suite's job.

All three take `-C <dir>`.

## Decision and rule candidates

With the `captures` setting on, cogit also proposes ADRs on its own: when a session that changed
code ends, the side model looks for the lasting decisions and checkable rules it made (see
[Decisions and rules](map.md#decisions-and-rules) on the map). They are offered in the pull
request band of the branch the session ran on, where **Write** turns a decision into an ADR and
a rule into a line in the rules file. The terminal path stays:

```
cogit adr candidates          # what waits, and what you accepted
cogit adr accept c1a2b3c4     # decision: a proposed ADR; rule: a line in docs/rules.md
cogit adr dismiss c1a2b3c4    # never proposed again
```

`adr candidates --json` prints the store (`{ schema, items }`). The map's **Write** takes the
same function; the map server writes nothing else into a repository.
