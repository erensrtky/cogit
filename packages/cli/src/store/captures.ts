import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeAdr } from "../adr.js";
import { IsoDate } from "../schema/common.js";
import { atomicWriteJson, readJson } from "./fs.js";
import { withLock } from "./lock.js";
import { projectPaths } from "./paths.js";

/**
 * Decision candidates (the store that was captured work until schema 3). At
 * session end a side model proposes at most a few lasting decisions the session
 * made; the user accepts one, which writes it as a `proposed` ADR, or
 * dismisses it, which keeps it from being proposed again. The store is local to
 * the machine (`.cogit/state/captures.json`, never committed).
 *
 * An item's id is minted once and never derived from its text. An item belongs
 * to the session it came from, and names the messages (thought refs) behind it.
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

export const CaptureItem = z.object({
  id: z.string().regex(CAPTURE_ID),
  title: z.string().trim().min(1).max(CANDIDATE_TITLE_MAX),
  context: z.string().max(SECTION_MAX).default(""),
  decision: z.string().min(1).max(SECTION_MAX),
  consequences: z.string().max(SECTION_MAX).default(""),
  /** Repository-relative globs, picked from the folders the session touched. */
  scope: z.array(z.string().min(1).max(300)).max(10).default([]),
  /** The recorded messages (thought refs) the decision came from. */
  sources: z.array(z.string().min(1).max(128)).max(10).default([]),
  state: CaptureState,
  /** The recorded session the candidate came from. */
  source: z.object({
    sessionId: z.string().regex(SESSION_ID),
  }),
  /** The ADR an accepted candidate became, repository-relative. */
  adrFile: z.string().min(1).max(300).optional(),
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

/** One decision the model proposes. */
export interface CandidateDraft {
  title: string;
  context: string;
  decision: string;
  consequences: string;
  scope: string[];
  sources: string[];
}

/**
 * Adds one session's candidates as `suggested`. A title the store already holds,
 * in any state, is not added again: a dismissed decision stays dismissed.
 * Returns only the items it added.
 */
export async function addCandidates(
  root: string,
  sessionId: string,
  drafts: readonly CandidateDraft[],
  now: string,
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
        const title = oneLine(draft.title).slice(0, CANDIDATE_TITLE_MAX);
        const decision = draft.decision.trim().slice(0, SECTION_MAX);
        if (title === "" || decision === "" || known.some((seen) => sameText(seen, title)))
          continue;
        const id = newCaptureId(taken);
        taken.add(id);
        known.push(title);
        const item: CaptureItem = {
          id,
          title,
          context: draft.context.trim().slice(0, SECTION_MAX),
          decision,
          consequences: draft.consequences.trim().slice(0, SECTION_MAX),
          scope: draft.scope.slice(0, 10),
          sources: draft.sources.slice(0, 10),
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
 * Accepts a suggested candidate: writes it with `adr new`'s writer as a
 * `proposed` ADR in the repository at `gitRoot`, then marks the item accepted
 * with the file. The one path both `cogit adr accept` and the map's Accept
 * take. The store's lock is held across both, so one candidate never becomes
 * two files.
 */
export async function acceptCandidate(
  root: string,
  gitRoot: string,
  id: string,
  now: string,
): Promise<CaptureItem> {
  const paths = projectPaths(root);
  return withLock(
    paths.lock("captures"),
    async () => {
      const items = (await readCaptures(root)).items.map((item) => ({ ...item }));
      const item = suggested(items, id, "accepted");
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
      item.state = "accepted";
      item.adrFile = written.file;
      item.updatedAt = now;
      await atomicWriteJson(paths.captures, { schema: CAPTURES_SCHEMA, items });
      return item;
    },
    { timeoutMs: 5000 },
  );
}
