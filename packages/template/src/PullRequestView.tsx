import { type ReactNode, useEffect, useState } from "react";
import type { ViewPrCandidate, ViewPullRequest } from "../../cli/src/view/model.js";
import { type CopyState, copyText } from "./clipboard.js";
import { loadPullRequest, saveCaptureState } from "./data.js";
import { formatStamp } from "./format.js";
import { MermaidDiagram } from "./MermaidDiagram.js";
import {
  attentionHeading,
  candidateHeading,
  domAnchor,
  pullRequestCounts,
  pullRequestState,
  ruleState,
  shapeDiagram,
} from "./pullRequest.js";

type Model = ViewPullRequest["model"];
type Thought = Model["thoughts"][number];
type Rule = NonNullable<Model["rules"]>[number];

type Asked =
  | { status: "embedded" }
  | { status: "asking" }
  | { status: "answered"; pr: ViewPullRequest | null }
  | { status: "failed" };

/**
 * The map's Pull request view: the checked-out branch as `cogit pr` describes
 * it, for the person about to open the pull request. A page the local server
 * served asks for the branch each time the view opens, and again whenever the
 * window comes back into view (the user switched branches in a terminal),
 * since switching branches does not rebuild the map; a saved page shows the branch it was built on and
 * says so. The branch reads as layers: a band of what asks to be looked at,
 * then the rules, the ADRs, the thoughts and the commits no thought explains;
 * the band and the first two layers start open. A thought opens its card,
 * where the Shape and the diff are; the copy button takes the same Markdown
 * `cogit pr` prints.
 */
export function PullRequestView({
  pr,
  builtAt,
  live,
  onSelect,
}: {
  /** The view as of the build. */
  pr: ViewPullRequest | undefined;
  builtAt: string;
  /** The local server to ask for the branch now; absent on a saved page. */
  live?: { dir: string; token: string } | undefined;
  onSelect: (sessionId: string, messageId: string) => void;
}) {
  const [asked, setAsked] = useState<Asked>(() =>
    live === undefined ? { status: "embedded" } : { status: "asking" },
  );
  const dir = live?.dir;
  const token = live?.token;
  useEffect(() => {
    if (dir === undefined || token === undefined) return;
    let current = true;
    // Asking again keeps the view on screen until the answer comes.
    const ask = () =>
      loadPullRequest(dir, token).then(
        (answer) => {
          if (current) setAsked({ status: "answered", pr: answer });
        },
        () => {
          if (current) setAsked({ status: "failed" });
        },
      );
    const askAgain = () => {
      if (document.visibilityState === "visible") void ask();
    };
    void ask();
    window.addEventListener("focus", askAgain);
    document.addEventListener("visibilitychange", askAgain);
    return () => {
      current = false;
      window.removeEventListener("focus", askAgain);
      document.removeEventListener("visibilitychange", askAgain);
    };
  }, [dir, token]);

  if (asked.status === "asking") return <p className="graph-status empty">Reading the branch…</p>;
  const shown = asked.status === "answered" ? (asked.pr ?? undefined) : pr;
  const note =
    asked.status === "answered"
      ? undefined
      : asked.status === "failed"
        ? `Could not ask cogit for the branch now; this is the branch as of ${formatStamp(builtAt)}.`
        : `As of ${formatStamp(builtAt)}, when this page was built.`;
  return <PullRequestBody pr={shown} note={note} onSelect={onSelect} live={live} />;
}

function PullRequestBody({
  pr,
  note,
  onSelect,
  live,
}: {
  pr: ViewPullRequest | undefined;
  note: string | undefined;
  onSelect: (sessionId: string, messageId: string) => void;
  live?: { dir: string; token: string } | undefined;
}) {
  const [copy, setCopy] = useState<CopyState>("idle");
  const state = pullRequestState(pr);
  const noteLine = note === undefined ? null : <p className="muted pr-note">{note}</p>;
  const empty = (text: string) => (
    <div className="pr-view pr-empty">
      <p>{text}</p>
      {noteLine}
    </div>
  );
  if (state.kind === "none")
    return empty(
      "No pull request to show: this project is not in git, has no commit yet, or has no branch to merge into.",
    );
  if (state.kind === "on-base")
    return empty(
      `You are on ${state.base}, where pull requests merge. This view fills on a branch that has commits ${state.base} does not have yet.`,
    );
  if (state.kind === "no-commits")
    return empty(
      `${state.branch ?? "This HEAD"} has no commits that ${state.base} does not have yet.`,
    );

  const { model, markdown } = state.pr;
  return (
    <div className="pr-view">
      {noteLine}
      <header className="pr-head">
        <div>
          <h2>
            {state.pr.branch ?? "HEAD"} <span className="muted">→ {state.pr.base}</span>
          </h2>
          {model.issues !== undefined && model.issues.length > 0 ? (
            <p className="pr-issue">Issue: {model.issues.join(", ")}</p>
          ) : null}
          <p className="muted">{pullRequestCounts(state.pr)}</p>
        </div>
        <div className="pr-copy">
          <button
            type="button"
            className="outline-button"
            title="The Markdown `cogit pr` prints, ready to paste as the pull request's description"
            onClick={() => {
              void copyText(markdown).then((ok) => setCopy(ok ? "copied" : "failed"));
            }}
          >
            Copy as PR description
          </button>
          {copy === "copied" ? <span className="muted">Copied.</span> : null}
          {copy === "failed" ? (
            <span className="muted">Could not copy; run `cogit pr` instead.</span>
          ) : null}
        </div>
      </header>

      {model.goals.length > 0 ? (
        <section className="pr-section">
          <h3>Goal</h3>
          <ul>
            {model.goals.map((goal) => (
              <li key={goal.sessionId}>
                {goal.text} <span className="muted">— {goal.sessionTitle}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <CandidateBand candidates={state.pr.candidates ?? []} live={live} />

      <AttentionBand model={model} />

      <Layer anchor="layer-rules" number={1} title="Rules" open>
        <RulesLayer rules={model.rules ?? []} />
      </Layer>

      <Layer anchor="layer-why" number={2} title="Why: the decisions it falls under" open>
        {(model.adrs ?? []).length === 0 ? (
          <p className="muted">No ADR covers the files this branch changes.</p>
        ) : (
          <ul className="pr-adrs">
            {(model.adrs ?? []).map((adr) => (
              <li key={adr.file} id={domAnchor(`adr-${adr.id}`)}>
                <strong>ADR {adr.id}</strong> {adr.removed === true ? "" : adr.title}
                {adr.status === "proposed" && adr.removed !== true ? (
                  <span className="muted"> (proposed)</span>
                ) : null}{" "}
                <span className="muted">
                  — {adr.file}
                  {adr.removed === true
                    ? " — removed in this branch"
                    : adr.added === true
                      ? " — added in this branch"
                      : adr.changed
                        ? " — changed in this branch"
                        : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Layer>

      <Layer anchor="layer-thoughts" number={3} title={`Thoughts (${model.thoughts.length})`}>
        {model.thoughts.length === 0 ? (
          <p className="muted">No recorded thought is behind these commits.</p>
        ) : (
          model.thoughts.map((thought) => (
            <ThoughtCard key={thought.id} thought={thought} onSelect={onSelect} />
          ))
        )}
      </Layer>

      <Layer
        anchor="layer-unlinked"
        number={4}
        title={`Commits without a recorded thought (${model.unlinked.length})`}
      >
        {model.unlinked.length === 0 ? (
          <p className="muted">None: every commit carries a recorded thought.</p>
        ) : (
          <ul className="pr-commits">
            {model.unlinked.map((commit) => (
              <li key={commit.full} id={domAnchor(`commit-${commit.short}`)}>
                <code>{commit.short}</code> {commit.subject}
              </li>
            ))}
          </ul>
        )}
      </Layer>
    </div>
  );
}

/**
 * Opens the layers around an anchor's element and scrolls to it, marking it
 * for a moment so the eye finds it.
 */
function goTo(anchor: string): void {
  const target = document.getElementById(domAnchor(anchor));
  if (target === null) return;
  for (let node: HTMLElement | null = target; node !== null; node = node.parentElement)
    if (node instanceof HTMLDetailsElement) node.open = true;
  target.scrollIntoView({ block: "center", behavior: "smooth" });
  target.classList.add("pr-flash");
  window.setTimeout(() => target.classList.remove("pr-flash"), 1400);
}

/**
 * The candidates of this branch: a decision or rule the session settled on but
 * no one has written yet. Writing one is the human gate; merging a branch that
 * kept its candidates writes nothing, and a merged branch is not shown here
 * again. Over `file://` there is no server to write through, so the buttons are
 * left out.
 */
function CandidateBand({
  candidates,
  live,
}: {
  candidates: readonly ViewPrCandidate[];
  live?: { dir: string; token: string } | undefined;
}) {
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [written, setWritten] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = candidates.filter((candidate) => !done.has(candidate.id));
  if (shown.length === 0) return null;
  const rules = shown.filter((candidate) => candidate.kind === "rule").length;
  const decisions = shown.length - rules;
  const write = (candidate: ViewPrCandidate): void => {
    if (live === undefined) return;
    setBusy(candidate.id);
    setError(null);
    void saveCaptureState(live.dir, candidate.id, "accepted", live.token).then(
      (file) => {
        setBusy(null);
        setDone((previous) => new Set([...previous, candidate.id]));
        setWritten(file ?? null);
      },
      (err: Error) => {
        setBusy(null);
        setError(err.message);
      },
    );
  };
  return (
    <section className="pr-band pr-band-candidates">
      <h3>{candidateHeading(rules, decisions)}</h3>
      <ul>
        {shown.map((candidate) => (
          <li key={candidate.id} className={`pr-candidate pr-candidate-${candidate.kind}`}>
            <span className="pr-candidate-kind">
              {candidate.kind === "rule" ? "Rule" : "Decision"}
            </span>{" "}
            {candidate.title}
            {live === undefined ? null : (
              <button
                type="button"
                className="outline-button pr-candidate-write"
                disabled={busy === candidate.id}
                title={
                  candidate.kind === "rule"
                    ? "Append this rule to the rules file"
                    : "Write this decision as a proposed ADR"
                }
                onClick={() => write(candidate)}
              >
                {busy === candidate.id ? "Writing…" : "Write"}
              </button>
            )}
          </li>
        ))}
      </ul>
      {written === null ? null : <p className="muted">Wrote {written}.</p>}
      {error === null ? null : <p className="muted">{error}</p>}
    </section>
  );
}

/** The band: what asks to be looked at, each line taking you to its layer. */
function AttentionBand({ model }: { model: Model }) {
  const items = model.attention ?? [];
  if (items.length === 0)
    return (
      <section className="pr-band pr-band-empty">
        <p>Nothing to look at.</p>
      </section>
    );
  return (
    <section className="pr-band">
      <h3>{attentionHeading(items.length)}</h3>
      <ul>
        {items.map((item, index) => (
          <li key={`${item.anchor}-${item.kind}-${index}`} className={`pr-band-${item.kind}`}>
            <button type="button" className="link-button" onClick={() => goTo(item.anchor)}>
              {item.text}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One layer of the onion, a `<details>` the reader opens and closes. */
function Layer({
  anchor,
  number,
  title,
  open = false,
  children,
}: {
  anchor: string;
  number: number;
  title: string;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="pr-layer" id={domAnchor(anchor)} open={open}>
      <summary>
        <span className="pr-layer-number">{number}</span> {title}
      </summary>
      <div className="pr-layer-body">{children}</div>
    </details>
  );
}

/** Layer 1: the rules the branch changes, then the ones it touches without changing. */
function RulesLayer({ rules }: { rules: readonly Rule[] }) {
  if (rules.length === 0)
    return <p className="muted">This branch changes no rule and touches none.</p>;
  const changed = rules.filter((rule) => rule.change !== "touched");
  const touched = rules.filter((rule) => rule.change === "touched");
  return (
    <>
      {changed.length > 0 ? (
        <ul className="pr-rules">
          {changed.map((rule) => (
            <RuleItem key={rule.id} rule={rule} />
          ))}
        </ul>
      ) : null}
      {touched.length > 0 ? (
        <>
          <h4>Touched, unchanged</h4>
          <ul className="pr-rules">
            {touched.map((rule) => (
              <RuleItem key={rule.id} rule={rule} />
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}

function RuleItem({ rule }: { rule: Rule }) {
  return (
    <li id={domAnchor(`rule-${rule.id}`)} className={`pr-rule pr-rule-${rule.change}`}>
      <strong>{rule.id}</strong> {rule.change === "removed" ? <del>{rule.text}</del> : rule.text}{" "}
      <span
        className={`pr-rule-state${
          rule.testStatus === "failing"
            ? " pr-rule-failing"
            : rule.tested || rule.testStatus === "passing"
              ? ""
              : " pr-rule-untested"
        }`}
      >
        {ruleState(rule)}
      </span>
      {rule.source === undefined ? null : <span className="muted"> · {rule.source}</span>}
      {rule.forIssue === true ? <span className="pr-rule-issue"> · this issue</span> : null}
      {rule.oldText === undefined ? null : (
        <div className="muted pr-rule-old">
          was: <del>{rule.oldText}</del>
        </div>
      )}
    </li>
  );
}

function ThoughtCard({
  thought,
  onSelect,
}: {
  thought: Thought;
  onSelect: (sessionId: string, messageId: string) => void;
}) {
  const diagram = shapeDiagram(thought.shape);
  // The Shape is drawn only once the reader opens it: a closed box has no size to fit it to.
  const [more, setMore] = useState(false);
  const rejected = [
    ...thought.alternatives,
    ...thought.agentDecisions.flatMap((decision) => decision.alternatives),
  ];
  return (
    <article className="pr-thought" id={domAnchor(`thought-${thought.id}`)}>
      <button
        type="button"
        className="pr-thought-title"
        title="Open the message: its Intent, Shape and Code"
        onClick={() => onSelect(thought.sessionId, thought.id)}
      >
        <span className="muted">{thought.label}</span> {thought.title}
      </button>
      <p className="muted pr-session">{thought.sessionTitle}</p>
      {(thought.rules ?? []).length > 0 ? (
        <p className="pr-thought-rules">
          {(thought.rules ?? []).map((id) => (
            <button
              key={id}
              type="button"
              className="pr-rule-tag"
              title="Go to the rule"
              onClick={() => goTo(`rule-${id}`)}
            >
              {id}
            </button>
          ))}
        </p>
      ) : null}
      {thought.why ? <p>Why: {thought.why}</p> : null}
      {thought.agentDecisions.length > 0 ? (
        <ul>
          {thought.agentDecisions.map((decision) => (
            <li key={decision.title}>
              Agent decided: {decision.title}
              {decision.why ? <span className="muted"> — {decision.why}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {rejected.length > 0 ? (
        <>
          <h4>Considered and rejected</h4>
          <ul>
            {rejected.map((alt) => (
              <li key={alt.option}>
                {alt.option}
                {alt.why ? <span className="muted"> — {alt.why}</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {thought.ledHere.length > 0 ? (
        <>
          <h4>Led here</h4>
          <ul>
            {thought.ledHere.map((step) => (
              <li key={step.id}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => onSelect(thought.sessionId, step.id)}
                >
                  {step.label} {step.title}
                </button>
                {step.why ? <span className="muted"> — {step.why}</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <details
        className="pr-more"
        onToggle={(event) => setMore((event.currentTarget as HTMLDetailsElement).open)}
      >
        <summary>
          {diagram === undefined ? "Commits" : "Shape and commits"} ({thought.commits.length})
        </summary>
        {diagram === undefined || !more ? null : (
          <MermaidDiagram source={diagram} className="pr-shape" interactive wheelZoom={false} />
        )}
        <ul className="pr-commits">
          {thought.commits.map((commit) => (
            <li key={commit.full}>
              <code>{commit.short}</code> {commit.subject}
            </li>
          ))}
        </ul>
      </details>
    </article>
  );
}
