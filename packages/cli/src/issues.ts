/**
 * The issue a pull request is for (the onion's outer layer): an id such as
 * `YEL-178`, read from the branch name and the commits' `Refs:` trailers. cogit
 * never talks to a tracker; the id is only a name. Nothing is guessed: only the
 * prefixes the user set in `issueKeys` count, so text like `UTF-8` is never an
 * issue unless `UTF` is one of them.
 */

/** What a prefix in `issueKeys` looks like once upper-cased. */
export const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9]*$/;

/**
 * The issue ids in a branch name: a path segment that starts with `KEY-n`,
 * followed by `-` or the segment's end (`yel-178-rules`, `feat/yel-178`). Case
 * does not matter; the id comes back upper-cased.
 */
export function branchIssues(branch: string, keys: readonly string[]): string[] {
  if (keys.length === 0) return [];
  const pattern = new RegExp(`^(${keys.join("|")})-(\\d+)(?:-|$)`, "i");
  const out: string[] = [];
  for (const segment of branch.split("/")) {
    const match = pattern.exec(segment);
    if (match === null) continue;
    const id = `${(match[1] as string).toUpperCase()}-${match[2]}`;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * The issue ids in `Refs:` trailer values, in order. Only whole `KEY-n` words
 * of a set prefix count; the commit body is never read.
 */
export function refsIssues(values: readonly string[], keys: readonly string[]): string[] {
  if (keys.length === 0) return [];
  const pattern = new RegExp(`\\b(?:${keys.join("|")})-\\d+\\b`, "g");
  const out: string[] = [];
  for (const value of values)
    for (const match of value.matchAll(pattern)) if (!out.includes(match[0])) out.push(match[0]);
  return out;
}

/** The pull request's issue ids: the branch's first, then the trailers', each once. */
export function prIssues(input: {
  branch: string | undefined;
  refs: readonly string[];
  keys: readonly string[];
}): string[] {
  const keys = input.keys.filter((key) => ISSUE_KEY_PATTERN.test(key));
  const out = input.branch === undefined ? [] : branchIssues(input.branch, keys);
  for (const id of refsIssues(input.refs, keys)) if (!out.includes(id)) out.push(id);
  return out;
}
