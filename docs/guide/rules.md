# Rules

A rule is one sentence the code must keep: "An end time cannot come before the start." cogit
reads the rules of your repository, finds the code that says it keeps them, and puts them on
top of a pull request so a reviewer sees what the branch changes in them before reading any
diff. An agent can also write a rule with `cogit rules add`; cogit never checks rules inside
your code.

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

## Writing a rule

```sh
cogit rules add "Prices are stored in cents." --source ADR-0004
```

The command appends the rule with the next number, `- R14: Prices are stored in cents.
(ADR-0004)`, and prints the file it wrote. A missing file is created with a `# Rules` heading;
the write runs under a lock, so two processes never mint the same number. It changes only the
file: the commit is yours, as with `cogit adr new`. The `R\d+` id pattern is required for
`add`; with another pattern the next number cannot be read, so the command stops instead of
guessing.

Agents reach the same path two ways: the `cogit:adr` skill teaches an agent to offer a checkable
rule beside a lasting decision, and the session-end pass proposes rules it noticed, which show
up in the branch's pull request band (below).

## Tagging code

Write `@rule R12` anywhere in a file, in whatever comment syntax the language has; several
ids go after one tag, `@rule R12 R13`. cogit does not know comment syntax: it searches the
text, and a tag covers the whole file. When a test file tags a rule (`*.test.*`, `*_test.*`,
`*.spec.*`, or anything under `tests/`, `test/`, `spec/`), the rule counts as **tested**.

## Test results

cogit never writes or runs tests, but it can read what your test tool wrote. Most can write
JUnit XML (vitest `--reporter=junit`, jest-junit, `pytest --junitxml`, PHPUnit `--log-junit`,
go-junit-report). Point cogit at the files:

```sh
cogit config set rules '{"testResults":["reports/junit.xml"]}'
```

A test case counts for a rule when its name or class names the rule's id (`R12 rejects an end
before the start`), or when its file is a test file that tags the rule with `@rule`. A rule
then reads **test passes** when its cases pass and **test failing** when one fails (a skipped
case counts for nothing); a rule no case counts for reads as before, tested or no test.

When a result file is older than the head commit, the results were not run on this code:
cogit says **test results are older than the head** and reads none of them, so an old run
neither vouches for a rule nor raises a false alarm. In CI a fresh checkout makes every file
new, so this check only helps locally; there, write the results and run `cogit pr` in the same
job. With no `testResults`, or no file at those paths, nothing changes.

## In the terminal

```sh
cogit rules            # each rule, how many files tag it, whether a test does (and passes)
cogit rules --json     # the same for an agent: { "version": 1, "rules": [...] }; with test
                       # results each rule has "testStatus": passing, failing or none
cogit rules --check    # an id used twice, a tag naming no rule; exits 1 on one
cogit rules add "one checkable sentence" --source ADR-0004  # append with the next number
cogit why src/time.ts  # also lists the rules the file tags, with their text
```

These read the working tree, edits not yet committed included, so an agent can check before
it commits.

## In a pull request

`cogit pr` and the map's Pull request view read the branch as layers:

1. A band, **N things to look at**: rules the branch adds, changes or removes, test results
   older than the head, rules whose test is failing, rules it adds or touches that no test
   checks, ADRs it adds or changes, new dependencies (`package.json`,
   `composer.json`, `requirements*.txt`, `pyproject.toml`, `go.mod`, `Cargo.toml`), migrations
   and schema files, and commits without a recorded thought. Each line links to its place
   below. With nothing to show it reads "Nothing to look at."
2. **Rules**: the rules the branch changes (the old text struck through), then the ones its
   files tag without changing them, each marked added, changed, tested or no test (with test
   results: test passes or test failing).
3. **Decisions**: the ADRs the branch falls under ([more](adr.md)).
4. **Thoughts** and the **commits without a recorded thought**, closed until you open them.

The pull request side reads the base and the head commits, never the working tree, so an edit
you have not committed stays out of the description. A repository without a rules file gets
only the band's rule-free lines.

Above that band the map's Pull request view may show one more line, **Suggested, not yet
written**: the rules and decisions the sessions on this branch settled on but no one has
written yet, each with a **Write** button. Writing a rule appends it to this file; writing a
decision makes a proposed ADR. The line is only for the branch the session ran on, so merging
the branch writes nothing and needs no cleanup.

### The issue

A pull request is usually for one issue, and a rule's source is often that issue's id
(`- R7: Prices are stored in cents. (YEL-178)`). Tell cogit your tracker's prefixes and it
reads the issue from the branch name (`yel-178-prices`, `feat/yel-178`) and from `Refs:`
trailers (`Refs: YEL-178`):

```sh
cogit config set issueKeys YEL,PROJ
```

The map's Pull request view then shows `Issue: YEL-178` beside the branch, and a rule whose
source is that id is marked **this issue** in the rules layer. Only the prefixes you set count,
so `UTF-8` in a commit is never an issue; cogit never talks to the tracker. `cogit pr` keeps
the issue out of the description unless you turn on `issueKeysInPr`, so an internal tracker's
ids stay out of a public pull request.

## Settings

The file, the id pattern, the test globs and the test result files are one setting, `rules`:

```sh
cogit config set rules '{"path":"RULES.md","idPattern":"REQ-\\d+"}'
```

A field you leave out keeps its default. See [Settings](settings.md#rules).
