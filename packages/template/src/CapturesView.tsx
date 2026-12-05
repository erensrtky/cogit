import { type ReactNode, useEffect, useState } from "react";
import { timeSince } from "../../cli/src/view/inbox.js";
import type { ViewCapture, ViewSession } from "../../cli/src/view/model.js";
import { pageToken, saveCaptureState } from "./data.js";
import { formatStamp } from "./format.js";

/**
 * Decisions: the lasting decisions a side model found in the sessions when
 * they closed. "Suggested" holds the candidates (Accept writes a `proposed` ADR,
 * Dismiss keeps it from coming back), "Accepted" the last ten with their ADR
 * file. A candidate belongs to its session, so clicking a row opens that
 * session's card in the side panel, anchored on the session's first message.
 */

type CaptureState = ViewCapture["state"];
/** The states the user can set; `suggested` is only ever written by the session-end pass. */
type CaptureTarget = "accepted" | "dismissed";

/**
 * Whether the map shows the Decisions button: only while the setting is on and
 * a candidate waits or was accepted. A store of only dismissed candidates has
 * no button, and the setting off hides it.
 */
export function capturesButtonVisible(
  captures: readonly ViewCapture[] | undefined,
  setting: boolean | undefined,
): boolean {
  return (
    setting !== false &&
    (captures ?? []).some((item) => item.state === "suggested" || item.state === "accepted")
  );
}

function stateTarget(captures: readonly ViewCapture[], state: CaptureState) {
  return captures.filter((item) => item.state === state);
}

function byNewest(a: ViewCapture, b: ViewCapture): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}

/** Where clicking an item takes the map: the session's card. */
export interface CaptureSource {
  sessionTitle: string;
  /** The first message's `mN` label; absent when the session has no messages. */
  label?: string | undefined;
  /** The session to open; absent when the project no longer holds it. */
  sessionId?: string | undefined;
}

/**
 * An item belongs to its session (Story 15.2). The session's **first message in
 * send order** is the honest anchor — a session has no node of its own in the
 * record — and the map draws it as the session's root, even when the session
 * continues another one. A session with no messages anchors nowhere.
 */
export function captureSource(
  source: { sessionId: string },
  sessions: readonly ViewSession[],
): CaptureSource {
  const session = sessions.find((candidate) => candidate.sessionId === source.sessionId);
  if (session === undefined) return { sessionTitle: source.sessionId };
  const first = session.messages[0];
  const sessionTitle = session.title || session.sessionId;
  if (first === undefined) return { sessionTitle, sessionId: session.sessionId };
  return {
    sessionTitle,
    label: first.label ?? first.id,
    sessionId: session.sessionId,
  };
}

/**
 * How many candidates still wait in each session, for the map's badge.
 * Accepted and dismissed ones are handled and count nothing.
 */
export function captureCounts(captures: readonly ViewCapture[] | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of captures ?? []) {
    if (item.state !== "suggested") continue;
    counts.set(item.source.sessionId, (counts.get(item.source.sessionId) ?? 0) + 1);
  }
  return counts;
}

export function CapturesView({
  captures,
  sessions,
  dir,
  onSelectSession,
  onClose,
}: {
  captures: readonly ViewCapture[] | undefined;
  /** The project's sessions, for each item's source title and anchored message. */
  sessions: readonly ViewSession[];
  /** The project's path, for the state write. */
  dir: string;
  /** Opens one session's card in the side panel (the row's source click). */
  onSelectSession: (sessionId: string) => void;
  onClose: () => void;
}) {
  // The page is a snapshot; a state change is shown at once and the live page
  // swaps in the rebuilt model a moment later.
  const [items, setItems] = useState<readonly ViewCapture[]>(captures ?? []);
  // The row the user last clicked: each item is its own thing, even when three of
  // them come from the same session and open the same card.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setItems(captures ?? []), [captures]);
  const now = new Date().toISOString();

  function change(item: ViewCapture, state: CaptureTarget): void {
    const token = pageToken();
    if (token === null) {
      setError("This is a saved page; open it with `cogit open` to change the list.");
      return;
    }
    const previous = items;
    setError(null);
    setItems(items.map((row) => (row.id === item.id ? { ...row, state } : row)));
    void saveCaptureState(dir, item.id, state, token)
      .then((adrFile) => {
        if (adrFile === undefined) return;
        setItems((rows) => rows.map((row) => (row.id === item.id ? { ...row, adrFile } : row)));
      })
      .catch((err: unknown) => {
        setItems(previous);
        setError(err instanceof Error ? err.message : String(err));
      });
  }

  const review = stateTarget(items, "suggested").sort(byNewest);
  const accepted = stateTarget(items, "accepted").sort(byNewest).slice(0, 10);

  function row(item: ViewCapture, actions: ReactNode) {
    const source = captureSource(item.source, sessions);
    const age = timeSince(item.updatedAt, now);
    const selected = item.id === selectedId;
    return (
      <li key={item.id}>
        <div className={`capture-row${selected ? " is-active" : ""}`}>
          <button
            type="button"
            className="capture-open"
            title={formatStamp(item.updatedAt)}
            disabled={source.sessionId === undefined}
            onClick={() => {
              if (source.sessionId === undefined) return;
              setSelectedId(item.id);
              onSelectSession(source.sessionId);
            }}
          >
            <span className="capture-text">
              <span className="capture-task-mark" aria-hidden="true">
                {item.state === "accepted" ? "✓" : "○"}
              </span>
              {item.title}
            </span>
            {item.state === "suggested" ? (
              <span className="capture-decision">{item.decision}</span>
            ) : null}
            {item.state === "accepted" && item.adrFile !== undefined ? (
              <code className="capture-adr">{item.adrFile}</code>
            ) : item.scope.length > 0 ? (
              <span className="capture-scope">{item.scope.join(", ")}</span>
            ) : null}
            <span className="capture-meta">
              <span className="capture-session">{source.sessionTitle}</span>
              {source.label === undefined ? null : (
                <span className="capture-label">{source.label}</span>
              )}
              {age === "" ? null : <span className="capture-time">{age} ago</span>}
            </span>
          </button>
          <span className="capture-actions">{actions}</span>
        </div>
      </li>
    );
  }

  const empty = review.length === 0 && accepted.length === 0;

  return (
    <nav className="outline capture-view" aria-label="Decisions">
      <header className="outline-head capture-head">
        <span className="outline-title capture-title">Decisions</span>
        <span className="outline-badge capture-badge">{review.length}</span>
        <button
          type="button"
          className="drilldown-close"
          aria-label="Hide decisions"
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <p className="capture-note">
        Lasting decisions your sessions made, found when each session closes. Accept one to write it
        as a proposed ADR; you decide whether it is accepted.
      </p>
      {error === null ? null : <p className="muted capture-error">{error}</p>}
      <div className="outline-scroll">
        {empty ? (
          <p className="empty">
            No decisions yet. When a session that changed code makes a lasting decision, it shows up
            here.
          </p>
        ) : (
          <>
            {review.length === 0 ? null : (
              <section className="capture-section">
                <h3 className="capture-heading">
                  Suggested <span className="capture-hint">· found at session close</span>
                </h3>
                <ul className="capture-list">
                  {review.map((item) =>
                    row(
                      item,
                      <>
                        <button
                          type="button"
                          className="capture-action is-accept"
                          onClick={() => change(item, "accepted")}
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          className="capture-action"
                          onClick={() => change(item, "dismissed")}
                        >
                          Dismiss
                        </button>
                      </>,
                    ),
                  )}
                </ul>
              </section>
            )}
            {accepted.length === 0 ? null : (
              <details className="capture-section capture-done" open={review.length === 0}>
                <summary className="capture-heading">Accepted (last 10)</summary>
                <ul className="capture-list">{accepted.map((item) => row(item, null))}</ul>
              </details>
            )}
          </>
        )}
      </div>
    </nav>
  );
}
