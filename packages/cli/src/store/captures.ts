import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeAdr } from "../adr.js";
import { DEFAULT_RULES, type RulesSettings, writeRule } from "../rules.js";
import { IsoDate } from "../schema/common.js";
import { atomicWriteJson, readJson } from "./fs.js";
import { withLock } from "./lock.js";
import { projectPaths } from "./paths.js";

/**
 * Decision and rule candidates (the store that was captured work until schema
 * 3). At session end a side model proposes at most a few lasting decisions and
 * rules the session made; the user writes one from the pull request's band,
 * which turns a decision into a `proposed` ADR and a rule into a line in the
 * rules file, or dismisses it, which keeps it from being proposed again. The
 * store is local to the machine (`.cogit/state/captures.json`, never
 * committed).
 *
 * An item's id is minted once and never derived from its text. An item belongs
 * to the session it came from, names the messages (thought refs) behind it, and
 * remembers the branch the session ran on: a candidate is offered only in its
 * own branch's pull request, so a merge needs no cleanup.
 *
 * Schemas 1 and 2 held leftover work, a second copy of a tracker. Such a file is
 * copied as it is to `captures-archive.json` on the first read and the store
 * starts empty; the archive keeps every old item, and an older cogit reading
 * the new file sees an empty list.
 */

export const CAPTURES_SCHEMA = 3;

const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** A random `c` followed by eight hex characters. */
export const CAPTURE_ID = /^c[0-9a-f]{8}$/;
/** A title is a line, not a paragraph. */
export const CANDIDATE_TITLE_MAX = 200;
const SECTION_MAX = 2000;

export const CaptureState = z.enum(["suggested", "accepted", "dismissed"]);
export type CaptureState = z.infer<typeof CaptureState>;

/** What a candidate becomes when the user writes it: an ADR or a rules file line. */
export const CaptureKind = z.enum(["decision", "rule"]);
export type CaptureKind = z.infer<typeof CaptureKind>;

export const CaptureItem = z.object({
  id: z.string().regex(CAPTURE_ID),
  /** A decision's title, or a rule's one-sentence text. */
  title: z.string().trim().min(1).max(CANDIDATE_TITLE_MAX),
  context: z.string().max(SECTION_MAX).default(""),
  /** Empty for a rule candidate, whose text is its title. */
  decision: z.string().max(SECTION_MAX).default(""),
  consequences: z.string().max(SECTION_MAX).default(""),
  /** What accepting writes: a `proposed` ADR, or a line in the rules file. */
  kind: CaptureKind.default("decision"),
  /**
   * The branch the session ran on, so the candidate shows only in that branch's
   * pull request; empty on a detached HEAD or when it could not be read.
   */
  branch: z.string().max(300).default(""),
  /** Repository-relative globs, picked from the folders the session touched. */
  scope: z.array(z.string().min(1).max(300)).max(10).default([]),
  /** The recorded messages (thought refs) the decision came from. */
  sources: z.array(z.string().min(1).max(128)).max(10).default([]),
  /** What a rule comes from (an ADR, a spec item); unset for a decision. */
  ruleSource: z.string().min(1).max(200).optional(),
  state: CaptureState,
  /** The recorded session the candidate came from. */
  source: z.object({
    sessionId: z.string().regex(SESSION_ID),
  }),
  /** The ADR an accepted decision became, repository-relative. */
  adrFile: z.string().min(1).max(300).optional(),
  /** The rules file an accepted rule went into, repository-relative. */
  ruleFile: z.string().min(1).max(300).optional(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type CaptureItem = z.infer<typeof CaptureItem>;

export const Captures = z.object({
  schema: z.literal(CAPTURES_SCHEMA),
  items: z.array(CaptureItem).default([]),
});
export type Captures = z.infer<typeof Captures>;

/** A file from before schema 3: leftover work, kept only in the archive. */
const LegacyCaptures = z.object({
  schema: z.union([z.literal(1), z.literal(2)]),
  items: z.array(z.unknown()).default([]),
});

/** A missing file is an empty list, not an error. */
export function emptyCaptures(): Captures {
  return { schema: CAPTURES_SCHEMA, items: [] };
}

/** An id no item in `taken` uses; the model never picks one. */
export function newCaptureId(taken: ReadonlySet<string> = new Set()): string {
  for (;;) {
    const id = `c${randomBytes(4).toString("hex")}`;
    if (!taken.has(id)) return id;
  }
}

/**
 * What the user may do with a candidate: accept it (it becomes an ADR) or
 * dismiss it. Both are final: the model never brings back what the user saw.
 */
export const CAPTURE_TRANSITIONS: Readonly<Record<CaptureState, readonly CaptureState[]>> = {
  suggested: ["accepted", "dismissed"],
  accepted: [],
  dismissed: [],
};

export function canTransition(from: CaptureState, to: CaptureState): boolean {
  return CAPTURE_TRANSITIONS[from].includes(to);
}

export class UnknownCaptureError extends Error {
  constructor(readonly id: string) {
    super(`no decision candidate ${id}`);
  }
}

export class CaptureTransitionError extends Error {
  constructor(
    readonly id: string,
    readonly from: CaptureState,
    readonly to: CaptureState,
  ) {
    super(`candidate ${id} was already ${from}`);
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sameText(a: string, b: string): boolean {
  return oneLine(a).toLocaleLowerCase() === oneLine(b).toLocaleLowerCase();
}

/** Where an old store goes: `captures-archive.json`, or the next free numbered name. */
async function archiveTo(file: string, text: string): Promise<string> {
  const dir = dirname(file);
  for (let n = 1; ; n++) {
    const target = join(dir, n === 1 ? "captures-archive.json" : `captures-archive-${n}.json`);
    try {
      await writeFile(target, text, { flag: "wx" });
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

/**
 * The store as it is now. A missing file is empty. A schema 1 or 2 file (the
 * old leftover-work list) is copied as it is to the archive, the store starts
 * empty, and `warn` names the archive once: the next read finds schema 3. A
 * corrupt file is replaced with an empty store after a warning; the list is
 * local state and must never fail a build or a command.
 */
export async function readCaptures(
  root: string,
  warn?: (message: string) => void,
): Promise<Captures> {
  const file = projectPaths(root).captures;
  const read = await readJson(file);
  if (!read.found) return emptyCaptures();
  const parsed = "error" in read ? undefined : Captures.safeParse(read.value);
  if (parsed !== undefined && parsed.success) return parsed.data;
  const legacy = "error" in read ? undefined : LegacyCaptures.safeParse(read.value);
  if (legacy !== undefined && legacy.success) {
    const archive = await archiveTo(file, await readFile(file, "utf8"));
    await atomicWriteJson(file, emptyCaptures());
    warn?.(
      `Tasks became decision candidates; the old task list was moved to ${archive} (nothing was deleted)`,
    );
    return emptyCaptures();
  }
  warn?.(`ignored a corrupt ${file}; starting with an empty list of decision candidates`);
  // Replace it so the next read is clean; a failed repair is not fatal either.
  await atomicWriteJson(file, emptyCaptures()).catch(() => undefined);
  return emptyCaptures();
}

/** One decision or rule the model proposes. */
export interface CandidateDraft {
  /** `decision` unless the draft is a rule; a missing kind keeps the old meaning. */
  kind?: CaptureKind | undefined;
  /** A decision's title, or a rule's one-sentence text. */
  title: string;
  context?: string | undefined;
  /** Empty for a rule draft, whose text is its title. */
  decision?: string | undefined;
  consequences?: string | undefined;
  scope?: string[] | undefined;
  sources?: string[] | undefined;
  /** What a rule comes from (an ADR, a spec item). */
  ruleSource?: string | undefined;
}

/**
 * Adds one session's candidates as `suggested`. A title the store already holds,
 * in any state, is not added again: a dismissed decision stays dismissed. A
 * decision needs a decision body; a rule's text is its title. The branch is the
 * one the session ran on, and decides where the candidate is offered. Returns
 * only the items it added.
 */
export async function addCandidates(
  root: string,
  sessionId: string,
  drafts: readonly CandidateDraft[],
  now: string,
  branch = "",
): Promise<CaptureItem[]> {
  if (!SESSION_ID.test(sessionId)) throw new Error(`not a session id: ${sessionId}`);
  const paths = projectPaths(root);
  return withLock(
    paths.lock("captures"),
    async () => {
      const store = await readCaptures(root);
      const items = [...store.items];
      const known = items.map((item) => item.title);
      const taken = new Set(items.map((item) => item.id));
      const added: CaptureItem[] = [];
      for (const draft of drafts) {
        const kind = draft.kind ?? "decision";
        const title = oneLine(draft.title).slice(0, CANDIDATE_TITLE_MAX);
        const decision = (draft.decision ?? "").trim().slice(0, SECTION_MAX);
        if (title === "" || (kind === "decision" && decision === "")) continue;
        if (known.some((seen) => sameText(seen, title))) continue;
        const id = newCaptureId(taken);
        taken.add(id);
        known.push(title);
        const item: CaptureItem = {
          id,
          title,
          context: (draft.context ?? "").trim().slice(0, SECTION_MAX),
          decision,
          consequences: (draft.consequences ?? "").trim().slice(0, SECTION_MAX),
          kind,
          branch: branch.slice(0, 300),
          scope: (draft.scope ?? []).slice(0, 10),
          sources: (draft.sources ?? []).slice(0, 10),
          ...(draft.ruleSource === undefined || draft.ruleSource.trim() === ""
            ? {}
            : { ruleSource: draft.ruleSource.trim().slice(0, 200) }),
          state: "suggested",
          source: { sessionId },
          createdAt: now,
          updatedAt: now,
        };
        items.push(item);
        added.push(item);
      }
      if (added.length === 0) return [];
      await atomicWriteJson(paths.captures, { schema: CAPTURES_SCHEMA, items });
      return added;
    },
    { timeoutMs: 5000 },
  );
}

/** Finds a suggested item under the lock, or throws the error the caller maps. */
function suggested(items: CaptureItem[], id: string, to: CaptureState): CaptureItem {
  const item = items.find((candidate) => candidate.id === id);
  if (item === undefined) throw new UnknownCaptureError(id);
  if (!canTransition(item.state, to)) throw new CaptureTransitionError(id, item.state, to);
  return item;
}

/** Dismisses a suggested candidate: it is never proposed again. */
export async function dismissCandidate(
  root: string,
  id: string,
  now: string,
): Promise<CaptureItem> {
  const paths = projectPaths(root);
  return withLock(
    paths.lock("captures"),
    async () => {
      const items = (await readCaptures(root)).items.map((item) => ({ ...item }));
      const item = suggested(items, id, "dismissed");
      item.state = "dismissed";
      item.updatedAt = now;
      await atomicWriteJson(paths.captures, { schema: CAPTURES_SCHEMA, items });
      return item;
    },
    { timeoutMs: 5000 },
  );
}

/**
 * Accepts a suggested candidate: a decision is written with `adr new`'s writer
 * as a `proposed` ADR in the repository at `gitRoot`; a rule is appended to the
 * repository's rules file. The item is then marked accepted with the file. The
 * one path `cogit adr accept`, `cogit rules add`'s accept, and the map's Write
 * take. The store's lock is held across both, so one candidate never becomes
 * two files.
 */
export async function acceptCandidate(
  root: string,
  gitRoot: string,
  id: string,
  now: string,
  rulesSettings: RulesSettings = DEFAULT_RULES,
): Promise<CaptureItem> {
  const paths = projectPaths(root);
  return withLock(
    paths.lock("captures"),
    async () => {
      const items = (await readCaptures(root)).items.map((item) => ({ ...item }));
      const item = suggested(items, id, "accepted");
      if (item.kind === "rule") {
        const written = await writeRule(gitRoot, item.title, item.ruleSource, rulesSettings);
        item.ruleFile = written.file;
      } else {
        const written = await writeAdr(
          gitRoot,
          {
            title: item.title,
            scope: item.scope,
            supersedes: [],
            context: item.context,
            decision: item.decision,
            consequences: item.consequences,
            check: "",
          },
          now.slice(0, 10),
        );
        item.adrFile = written.file;
      }
      item.state = "accepted";
      item.updatedAt = now;
      await atomicWriteJson(paths.captures, { schema: CAPTURES_SCHEMA, items });
      return item;
    },
    { timeoutMs: 5000 },
  );
}
