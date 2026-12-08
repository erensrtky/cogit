import { describe, expect, it } from "vitest";
import { branchIssues, prIssues, refsIssues } from "../src/issues.js";
import { Config } from "../src/schema/config.js";

describe("issue ids (onion step 3)", () => {
  it("reads a segment that starts with KEY-n from the branch, in any case", () => {
    expect(branchIssues("yel-178-kurallar", ["YEL"])).toEqual(["YEL-178"]);
    expect(branchIssues("feat/YEL-178", ["YEL"])).toEqual(["YEL-178"]);
    expect(branchIssues("feat/yel-178/proj-9-x", ["YEL", "PROJ"])).toEqual(["YEL-178", "PROJ-9"]);
    // Not at a segment's start, or not followed by `-` or the end.
    expect(branchIssues("fix-yel-178", ["YEL"])).toEqual([]);
    expect(branchIssues("yel-178x", ["YEL"])).toEqual([]);
    expect(branchIssues("yel-178", [])).toEqual([]);
  });

  it("reads whole KEY-n words from Refs values, only for set prefixes", () => {
    expect(refsIssues(["YEL-200, UTF-8", "", "PROJ-3"], ["YEL"])).toEqual(["YEL-200"]);
    expect(refsIssues(["UTF-8"], ["UTF"])).toEqual(["UTF-8"]);
    expect(refsIssues(["XYEL-1 YEL-2a"], ["YEL"])).toEqual([]);
    expect(refsIssues(["YEL-1"], [])).toEqual([]);
  });

  it("puts the branch's issue first and lists each once", () => {
    expect(prIssues({ branch: "yel-178-x", refs: ["YEL-9", "YEL-178"], keys: ["YEL"] })).toEqual([
      "YEL-178",
      "YEL-9",
    ]);
    expect(prIssues({ branch: undefined, refs: ["YEL-9"], keys: ["YEL", "bad key"] })).toEqual([
      "YEL-9",
    ]);
  });

  it("is off by default and upper-cases the prefixes it accepts", () => {
    const config = Config.parse({ schema: 1 });
    expect(config.issueKeys).toEqual([]);
    expect(config.issueKeysInPr).toBe(false);
    expect(Config.parse({ schema: 1, issueKeys: [" yel ", "p2"] }).issueKeys).toEqual([
      "YEL",
      "P2",
    ]);
    expect(Config.safeParse({ schema: 1, issueKeys: ["2X"] }).success).toBe(false);
    expect(Config.safeParse({ schema: 1, issueKeys: ["Y-EL"] }).success).toBe(false);
  });
});
