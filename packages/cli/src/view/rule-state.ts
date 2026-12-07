import type { PrRule } from "../attention.js";

/**
 * `added · no test`: a rule's change in a pull request and whether a test tags
 * it. Runtime-free, so `cogit pr` and the map's Pull request view say it in
 * the same words.
 */
export function ruleState(rule: Pick<PrRule, "change" | "tested">): string {
  if (rule.change === "removed") return "removed";
  const test = rule.tested ? "tested" : "no test";
  return rule.change === "touched" ? test : `${rule.change} · ${test}`;
}
