import type { PrRule } from "../attention.js";

/**
 * `added · no test`: a rule's change in a pull request and what its test says.
 * With fresh test results a rule reads `test passes` or `test failing`;
 * otherwise `tested` when a test file tags it. Runtime-free, so `cogit pr` and
 * the map's Pull request view say it in the same words.
 */
export function ruleState(rule: Pick<PrRule, "change" | "tested" | "testStatus">): string {
  if (rule.change === "removed") return "removed";
  const test =
    rule.testStatus === "failing"
      ? "test failing"
      : rule.testStatus === "passing"
        ? "test passes"
        : rule.tested
          ? "tested"
          : "no test";
  return rule.change === "touched" ? test : `${rule.change} · ${test}`;
}
