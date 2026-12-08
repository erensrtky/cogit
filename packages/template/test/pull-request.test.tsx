import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ViewPullRequest } from "../../cli/src/view/model.js";
import { fixture } from "../src/fixture.js";
import { PullRequestView } from "../src/PullRequestView.js";
import { pullRequestCounts, pullRequestState, shapeDiagram } from "../src/pullRequest.js";

const ready = fixture.pullRequest as ViewPullRequest;
const empty = (branch: string | undefined, base: string): ViewPullRequest => ({
  ...ready,
  ...(branch === undefined ? { branch: undefined } : { branch }),
  base,
  model: { ...ready.model, thoughts: [], unlinked: [] },
});
const builtAt = "2026-10-24T12:00:00.000Z";
const render = (pr: ViewPullRequest | undefined) =>
  renderToStaticMarkup(createElement(PullRequestView, { pr, builtAt, onSelect: () => {} }));

describe("the Pull request view", () => {
  it("follows cogit pr: the branch against where it will merge", () => {
    expect(pullRequestState(undefined)).toEqual({ kind: "none" });
    expect(pullRequestState(ready)).toEqual({ kind: "ready", pr: ready });
    expect(pullRequestState(empty("main", "main"))).toEqual({ kind: "on-base", base: "main" });
    expect(pullRequestState(empty("main", "origin/main"))).toEqual({
      kind: "on-base",
      base: "origin/main",
    });
    expect(pullRequestState(empty("feat/x", "main"))).toEqual({
      kind: "no-commits",
      branch: "feat/x",
      base: "main",
    });
  });

  it("counts sessions, thoughts and every commit, linked or not", () => {
    expect(pullRequestCounts(ready)).toBe("1 session · 1 thought · 2 commits");
  });

  it("previews a Shape's first diagram, drawing a Flow as Mermaid", () => {
    expect(shapeDiagram(undefined)).toBeUndefined();
    expect(shapeDiagram([{ kind: "pseudo", text: "1. a\n2. b" }])).toBeUndefined();
    expect(shapeDiagram([{ kind: "mermaid", text: "flowchart TD", valid: false }])).toBeUndefined();
    expect(shapeDiagram([{ kind: "sequence", text: "sequenceDiagram" }])).toBe("sequenceDiagram");
    const flow = JSON.stringify({
      nodes: [
        { id: "a", kind: "event", label: "start" },
        { id: "b", kind: "fn", label: "work" },
      ],
      edges: [{ from: "a", to: "b" }],
      ordered: false,
    });
    expect(shapeDiagram([{ kind: "flow", text: flow }])).toContain("flowchart TD");
  });

  it("marks a rule whose test fails and says so in the band", () => {
    const html = render(ready);
    expect(html).toContain("R2&#x27;s test is failing");
    expect(html).toMatch(/class="pr-rule-state pr-rule-failing">test failing</);
  });

  it("shows the branch's goal, thoughts and unrecorded commits with a copy button", () => {
    const html = render(ready);
    expect(html).toContain("feat/template");
    expect(html).toContain("Copy as PR description");
    expect(html).toContain("Render the lineage map from build data");
    expect(html).toContain("Build the dev fixture");
    expect(html).toContain("ship the fixture as a JSON file");
    expect(html).toContain("Read data from the DOM");
    expect(html).toContain("chore: bump the lockfile");
  });

  it("reads as layers: the band, then rules and decisions open, thoughts and commits closed", () => {
    const html = render(ready);
    expect(html).toContain("6 things to look at");
    expect(html).toContain("R13 changed");
    expect(html.indexOf("things to look at")).toBeLessThan(html.indexOf('id="pr-layer-rules"'));
    expect(html).toContain('<details class="pr-layer" id="pr-layer-rules" open="">');
    expect(html).toContain('<details class="pr-layer" id="pr-layer-why" open="">');
    expect(html).toContain('<details class="pr-layer" id="pr-layer-thoughts">');
    expect(html).toContain('<details class="pr-layer" id="pr-layer-unlinked">');
    // A changed rule shows its old text; the card names the rules it touches.
    expect(html).toContain('id="pr-rule-R13"');
    expect(html).toContain("<del>The map reads its data from the page.</del>");
    expect(html).toContain("changed · tested");
    expect(html).toContain("added · no test");
    expect(html).toContain("Touched, unchanged");
    expect(html).toContain('class="pr-rule-tag"');
    expect(html).toContain("The map carries its data in the page");
    expect(html).toContain('id="pr-commit-bbbbbbb"');
    expect(html).toContain('id="pr-thought-m4"');
  });

  it("shows this branch's suggested candidates above the band", () => {
    const html = render(ready);
    expect(html).toContain("Suggested, not yet written: 1 rule, 1 decision");
    expect(html).toContain("The map reads its data from the page, never from a fetch.");
    expect(html).toContain("Only the template layer writes the map&#x27;s HTML.");
    expect(html.indexOf("Suggested, not yet written")).toBeLessThan(
      html.indexOf("6 things to look at"),
    );
    // A saved page has no server to write through, so no button.
    expect(html).not.toContain(">Write<");
  });

  it("says there is nothing to look at when the band is empty", () => {
    const html = render({ ...ready, model: { ...ready.model, attention: [], rules: [] } });
    expect(html).toContain("Nothing to look at.");
    expect(html).toContain("This branch changes no rule and touches none.");
  });

  it("says a saved page shows the branch it was built on", () => {
    expect(render(ready)).toContain("As of ");
    expect(render(undefined)).toContain("when this page was built");
  });

  it("asks the local server for the branch checked out now", () => {
    const html = renderToStaticMarkup(
      createElement(PullRequestView, {
        pr: ready,
        builtAt,
        live: { dir: "/p", token: "t" },
        onSelect: () => {},
      }),
    );
    expect(html).toContain("Reading the branch");
    expect(html).not.toContain("feat/template");
  });

  it("says why it is empty", () => {
    expect(render(undefined)).toContain("No pull request to show");
    expect(render(empty("main", "main"))).toContain("You are on main, where pull requests merge.");
    expect(render(empty("feat/x", "main"))).toContain(
      "feat/x has no commits that main does not have yet.",
    );
    expect(render(empty(undefined, "main"))).toContain("This HEAD has no commits");
  });
});
