# Rules

A rule is one sentence the code must keep: "An end time cannot come before the start." cogit
reads the rules of your repository, finds the code that says it keeps them, and puts them on
top of a pull request so a reviewer sees what the branch changes in them before reading any
diff. cogit only reads rules; it never writes or checks them in your code.

## The rules file

One rule per line in `docs/rules.md`:

```markdown
# Rules

- R12: An end time cannot come before the start. (ADR-0004)
- R13: Prices are stored in cents.
```

`R12` is the id. The parenthesis at the end is optional and names where the rule comes from:
an ADR, a spec item, a task id. There is no status field: a merged rule is an accepted rule.
Lines that are not list items starting with an id are left alone, so the file can carry
headings and prose.

## Tagging code

Write `@rule R12` anywhere in a file, in whatever comment syntax the language has; several
ids go after one tag, `@rule R12 R13`. cogit does not know comment syntax: it searches the
text, and a tag covers the whole file. When a test file tags a rule (`*.test.*`, `*_test.*`,
`*.spec.*`, or anything under `tests/`, `test/`, `spec/`), the rule counts as **tested**.
Whether that test passes is not cogit's to say.

## In the terminal

```sh
cogit rules            # each rule, how many files tag it, whether a test does
cogit rules --json     # the same for an agent: { "version": 1, "rules": [...] }
cogit rules --check    # an id used twice, a tag naming no rule; exits 1 on one
cogit why src/time.ts  # also lists the rules the file tags, with their text
```

These read the working tree, edits not yet committed included, so an agent can check before
it commits.

## In a pull request

`cogit pr` and the map's Pull request view read the branch as layers:

1. A band, **N things to look at**: rules the branch adds, changes or removes, rules it adds or
   touches that no test tags, ADRs it adds or changes, new dependencies (`package.json`,
   `composer.json`, `requirements*.txt`, `pyproject.toml`, `go.mod`, `Cargo.toml`), migrations
   and schema files, and commits without a recorded thought. Each line links to its place
   below. With nothing to show it reads "Nothing to look at."
2. **Rules**: the rules the branch changes (the old text struck through), then the ones its
   files tag without changing them, each marked added, changed, tested or no test.
3. **Decisions**: the ADRs the branch falls under ([more](adr.md)).
4. **Thoughts** and the **commits without a recorded thought**, closed until you open them.

The pull request side reads the base and the head commits, never the working tree, so an edit
you have not committed stays out of the description. A repository without a rules file gets
only the band's rule-free lines.

## Settings

The file, the id pattern and the test globs are one setting, `rules`:

```sh
cogit config set rules '{"path":"RULES.md","idPattern":"REQ-\\d+"}'
```

A field you leave out keeps its default. See [Settings](settings.md#rules).
