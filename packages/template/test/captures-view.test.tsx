import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ViewCapture, ViewSession } from "../../cli/src/view/model.js";
import {
  CapturesView,
  captureCounts,
  captureSource,
  capturesButtonVisible,
} from "../src/CapturesView.js";

const T0 = "2026-10-26T10:00:00.000Z";

const sessions = [
  {
    sessionId: "s1",
    title: "Parser work",
    messages: [
      { id: "m3", label: "m3", title: "Build it" },
      { id: "h4", label: "m4", title: "Then this" },
    ],
  },
] as unknown as ViewSession[];

const item = (
  over: Partial<ViewCapture> & { id: string; state: ViewCapture["state"] },
): ViewCapture => ({
  title: "some decision",
  context: "",
  decision: "the decision itself",
  consequences: "",
  scope: [],
  sources: [],
  source: { sessionId: "s1" },
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const items: ViewCapture[] = [
  item({
    id: "c00000001",
    state: "suggested",
    title: "Errors follow RFC 9457",
    decision: "Every error body is a problem+json document.",
    scope: ["src/http/**"],
  }),
  item({
    id: "c00000002",
    state: "accepted",
    title: "Queries live in src/db",
    adrFile: "docs/adr/0003-queries-live-in-src-db.md",
  }),
  item({ id: "c00000003", state: "accepted", title: "Accepted without a file", scope: ["lib/**"] }),
  item({ id: "c00000004", state: "dismissed", title: "gone" }),
];

function render(captures: ViewCapture[] | undefined, sessionsFor = sessions): string {
  return renderToStaticMarkup(
    createElement(CapturesView, {
      captures,
      sessions: sessionsFor,
      dir: "/p",
      onSelectSession: () => {},
      onClose: () => {},
    }),
  );
}

describe("CapturesView", () => {
  it("shows the suggested and accepted decisions, with Accept and Dismiss only on suggestions", () => {
    const html = render(items);
    expect(html).toContain('aria-label="Decisions"');
    expect(html).toContain("Accept one to write it as a proposed ADR");
    expect(html).toContain("Suggested");
    expect(html).toContain("Accepted (last 10)");
    expect(html).toContain("Errors follow RFC 9457");
    expect(html).toContain("Every error body is a problem+json document.");
    expect(html).toContain("src/http/**");
    expect(html).toContain("docs/adr/0003-queries-live-in-src-db.md");
    expect(html).toContain("lib/**");
    expect(html).toContain(">Accept<");
    expect(html).toContain(">Dismiss<");
    // Tasks' Done is gone: a decision is accepted or dismissed, never closed.
    expect(html).not.toContain(">Done<");
    expect(html).toContain("Parser work");
    expect(html).toContain("m3");
    // A dismissed candidate stays out of the list.
    expect(html).not.toContain("gone");
    // With nothing waiting, the accepted ones are shown open.
    expect(render([items[1] as ViewCapture])).toContain(
      '<details class="capture-section capture-done" open=""',
    );
  });

  it("is empty when nothing was found", () => {
    expect(render(undefined)).toContain("No decisions yet.");
    expect(render([item({ id: "c00000009", state: "dismissed" })])).toContain("No decisions yet.");
  });

  it("opens the session's card, and only a missing session cannot be opened", () => {
    const empty = render([item({ id: "c00000001", state: "suggested" })], [
      { sessionId: "s1", title: "Empty", messages: [] },
    ] as unknown as ViewSession[]);
    expect(empty).toContain("Empty");
    // A session with no messages still has a card to open.
    expect(empty).not.toContain("disabled");

    const gone = render([
      item({ id: "c00000002", state: "accepted", source: { sessionId: "gone" } }),
    ]);
    expect(gone).toContain("disabled");
  });
});

describe("the Decisions button", () => {
  it("shows only while the setting is on and a decision waits or was accepted", () => {
    expect(capturesButtonVisible(items, true)).toBe(true);
    expect(capturesButtonVisible(items, undefined)).toBe(true);
    expect(capturesButtonVisible(items, false)).toBe(false);
    expect(capturesButtonVisible([item({ id: "c00000009", state: "dismissed" })], true)).toBe(
      false,
    );
    expect(capturesButtonVisible([item({ id: "c00000008", state: "accepted" })], true)).toBe(true);
    expect(capturesButtonVisible([], true)).toBe(false);
    expect(capturesButtonVisible(undefined, true)).toBe(false);
  });
});

describe("an item's session anchor (Story 15.2)", () => {
  const session = (id: string, messages: { id: string; label?: string }[]): ViewSession =>
    ({
      sessionId: id,
      title: "",
      messages,
    }) as unknown as ViewSession;

  it("anchors on the session's first message in send order", () => {
    expect(
      captureSource({ sessionId: "s1" }, [session("s1", [{ id: "a1" }, { id: "a2" }])]),
    ).toEqual({
      sessionTitle: "s1",
      label: "a1",
      sessionId: "s1",
    });
  });

  it("anchors a session on its own first message even when it continues another", () => {
    const continuing = {
      sessionId: "s2",
      title: "",
      messages: [
        { id: "b1", continues: { sessionId: "s1", id: "a1", sessionTitle: "One" } },
        { id: "b2" },
      ],
    } as unknown as ViewSession;
    expect(captureSource({ sessionId: "s2" }, [session("s1", [{ id: "a1" }]), continuing])).toEqual(
      {
        sessionTitle: "s2",
        label: "b1",
        sessionId: "s2",
      },
    );
  });

  it("keeps the session for a session with no messages, and drops one the record lost", () => {
    expect(captureSource({ sessionId: "s1" }, [session("s1", [])])).toEqual({
      sessionTitle: "s1",
      sessionId: "s1",
    });
    expect(captureSource({ sessionId: "gone" }, [session("s1", [{ id: "a1" }])])).toEqual({
      sessionTitle: "gone",
    });
  });
});

describe("the session row's capture count", () => {
  it("counts the decisions still waiting per session, and nothing once handled", () => {
    const counts = captureCounts([
      item({ id: "c00000001", state: "suggested" }),
      item({ id: "c00000002", state: "suggested" }),
      item({ id: "c00000003", state: "accepted" }),
      item({ id: "c00000004", state: "dismissed" }),
      item({ id: "c00000005", state: "suggested", source: { sessionId: "s2" } }),
    ]);
    expect(counts.get("s1")).toBe(2);
    expect(counts.get("s2")).toBe(1);
    expect(captureCounts([item({ id: "c00000009", state: "accepted" })]).size).toBe(0);
    expect(captureCounts(undefined).size).toBe(0);
  });
});
