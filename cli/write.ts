// Changes to stored notes, shared by the CLI commands and `kb serve`.

import { existsSync, readFileSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { closest } from "./closest.ts";
import { type AnchorHashes, hashAnchors, hashAnchorsAt } from "./anchors.ts";
import { dropExpiredReceipts, heldInTrash, underLock, underLockPrepared } from "./audit.ts";
import { VERDICTS, type Verdict, type WriteOp, logEvent, readLog, rollUp } from "./log.ts";
import { BODY_CHARS, KbError, type Note, isValidScope, serializeNote, validateNote } from "./note.ts";
import { moveRepo } from "./repos.ts";
import { type RepoInfo, commitAt, headOf } from "./scope.ts";
import { rejectSecrets } from "./secrets.ts";
import { pruneFolder, pruneMemoryBackups } from "./session.ts";
import { pruneVersions, revertReceipt, saveReceipt } from "./versions.ts";
import { clearStaleCache, recordVerdicts } from "./stale.ts";
import { type Store, type StoredNote, noteRev, writeAtomic } from "./store.ts";
import { kickSync } from "./sync.ts";
import { requireTriggers } from "./trigger.ts";

/** A time as kb writes it: ISO 8601 in UTC, to the second. */
export const isoTime = (time: number) => new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");
export const nowIso = (date: Date = new Date()) => isoTime(date.getTime());

/**
 * Regenerate the derived files, commit, and start a background sync. The roll-up of the log, which
 * is due once per day, goes into the same commit.
 */
export function afterWrite(store: Store, message: string): void {
  store.writeIndex();
  clearStaleCache(store);
  rollUp(store);
  if (store.commit(message)) kickSync(store);
}

/**
 * Record a write of each note in the event log. The session comes from the command that runs.
 * `neighbors` are the close notes that `kb add` showed with the write. `from` is the unsaved
 * session that a recovery read.
 */
export function logWrites(store: Store, op: WriteOp, ids: string[], neighbors: string[] = [], from?: string): void {
  logEvent(store, ids.map((note) => ({ ev: "write" as const, note, op, ...(from ? { from } : {}), ...(neighbors.length > 0 ? { neighbors } : {}) })));
}

/**
 * `kb revert <id> <op>`: write back the exact bytes a note had before the change `op` that kb made
 * by itself. `done` is true when the note has them already. The lock holds from the read of the
 * file to the write, so no other kb write comes between. Refused when the note changed after kb
 * wrote it. `message` is the text of the commit.
 */
export function revertChange(store: Store, id: string, op: string, message = `kb: revert ${id} to the text before ${op}`): { path: string; done: boolean } {
  const result = store.withGitLock(() => revertReceipt(store, id, op));
  if (result === undefined) throw new KbError(`another kb command holds the store, so kb changed nothing in ${id}. Try again.`);
  if (result.done) return result;
  afterWrite(store, message);
  logWrites(store, "update", [id]);
  return result;
}

/** Every note of the store, or only the active (false) or trashed (true) ones. */
const poolOf = (store: Store, trashed?: boolean): StoredNote[] => (trashed === undefined ? [...store.notes(), ...store.notes({ trashed: true })] : store.notes({ trashed }));

/** Ids that contain the given text, in `trashed` notes only or in all. For a caller who remembers a part of an id. */
export function closeIds(store: Store, part: string, trashed?: boolean): string[] {
  const text = part.toLowerCase();
  if (!text) return [];
  return poolOf(store, trashed).filter((n) => n.id.includes(text)).map((n) => n.id).sort();
}

/**
 * The note of a whole id, or of a part of one that exactly one note has. `trashed` limits the part
 * to the notes in the trash (true) or the active notes (false), so `kb trash` never picks a note
 * that is in the trash already. Two notes with the part are an error that names both: a command
 * never guesses which note it changes.
 */
export function requireIdOrPart(store: Store, given: string, trashed?: boolean): StoredNote {
  const exact = store.find(given);
  if (exact) return exact;
  const ids = closeIds(store, given, trashed);
  if (ids.length === 1) return poolOf(store, trashed).find((n) => n.id === ids[0])!;
  if (ids.length > 1) {
    throw new KbError(`${ids.length} notes have "${given}" in their id: ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? `, and ${ids.length - 8} more` : ""}. Pass the whole id.`);
  }
  return requireNote(store, given);
}

export function requireNote(store: Store, id: string): StoredNote {
  const note = store.find(id);
  if (note) return note;
  const close = closeIds(store, id);
  const more = close.length > 8 ? `, and ${close.length - 8} more` : "";
  // The guess runs only when no id contains the text. It is a hint: kb never acts on it.
  const guess = close.length === 0 ? closest(id.toLowerCase(), poolOf(store).map((n) => n.id)) : [];
  const hint = guess.length > 0 ? `. Did you mean ${guess.join(" or ")}?` : "";
  throw new KbError(`no note with id "${id}"${close.length > 0 ? `. Ids with that text: ${close.slice(0, 8).join(", ")}${more}` : hint}`);
}

// A date, a time to the second or finer, and a zone. `Date.parse` alone takes "1" for the year 2001.
const FULL_ISO = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** The time `kb add --as-of` takes, as kb writes a time. A time after `now` is `now`. */
export function asOfTime(value: string, now = Date.now()): string {
  const [, year, month, day] = FULL_ISO.exec(value) ?? [];
  // `Date.parse` moves a day that the month does not have into the next month.
  const real = day !== undefined && new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDate() === Number(day);
  const time = real ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) throw new KbError("--as-of needs a full ISO time with a zone, such as 2026-01-31T12:00:00Z");
  return isoTime(Math.min(time, now));
}

/**
 * The hashes of the anchors of a note that is checked in its repo, in the checkout at `root`: of
 * the files as they are now, or with `commit` of the files at that commit, for a check that is
 * recorded at an earlier time. undefined when no anchor has a text to hash.
 */
export function checkedHashes(anchors: unknown, root: string, commit?: string | null): AnchorHashes | undefined {
  if (!Array.isArray(anchors) || !anchors.every((anchor) => typeof anchor === "string")) return undefined;
  const hashes = commit === undefined ? hashAnchors(anchors, root) : commit ? hashAnchorsAt(anchors, root, commit) : {};
  return Object.keys(hashes).length > 0 ? hashes : undefined;
}

/**
 * Merge the given fields over an active note. `repo` is where the change was made:
 * a change of content inside the note's own repo also records that repo's HEAD.
 * With `asOf`, the content comes from an earlier time (a session recovered later): the note is
 * verified at that time and at the commit of that time, never now. The caller refuses an `asOf`
 * before the note's last check, so old content never goes under a newer check. `from` is the
 * unsaved session that a recovery read, for the log.
 *
 * `auto`: kb writes the change by itself. The note gets the mark of a note that no person read
 * (Note.unconfirmed), with the session that wrote it. Under the git lock, from the read of the
 * file to the write, kb saves a receipt of the exact bytes before and after, and only then writes.
 * `op` names the receipt, which `kb revert` takes. When the receipt or the lock fails, nothing is written.
 * `onReceipt` gets the receipt after it is saved and before the write: a recovery puts it on its
 * list there, so a write that stops half way is on the list too. When it throws, nothing is written.
 * `confirm`: a person made the change, in the page, so it ends the mark, and the mark of an automatic audit rewrite (Note.rewritten_by_audit).
 * `rev`: the revision of the note that the writer saw (noteRev). A note that changed since then is refused with ChangedNoteError.
 */
export function updateNote(store: Store, given: Record<string, unknown> & { id: string }, repo: Pick<RepoInfo, "scope" | "head"> & { root?: string | null }, asOf?: string, from?: string, { auto, confirm = false, onReceipt, unchanged, rev }: { auto?: { by?: string }; confirm?: boolean; onReceipt?: (id: string, op: string) => void; unchanged?: (id: string) => KbError; rev?: string } = {}): { id: string; path: string; op?: string } {
  // The hashes of the anchors run git, and its filters, which may be slow: kb finds them before it takes the lock.
  // Under the lock the note must still be the one they were found for. Else kb finds them again.
  const prepare = () => {
    const seen = store.notes().find((n) => n.id === given.id);
    if (!seen) throw new KbError(`no active note with id "${given.id}"`);
    return anchorChecks(seen, given, repo, asOf);
  };
  // Under the lock, from the read of the note to its write and commit: a writer in between would lose this edit, or this edit theirs.
  return underLockPrepared(store, `update ${given.id}`, prepare, (checks): { id: string; path: string; op?: string } | null => {
    const existing = store.notes().find((n) => n.id === given.id);
    // The writer saw an older text: a save of the whole form would put it back over the newer one.
    if (existing && rev !== undefined && noteRev(existing) !== rev) throw new ChangedNoteError(existing.id);
    // Old text must not go under a check that landed while this write waited for the lock.
    if (existing && asOf !== undefined && Date.parse(existing.last_verified) > Date.parse(asOf)) throw new NewerNoteError(existing.id, existing.last_verified);
    if (existing && checks && anchorsOf(existing, given) !== checks.anchors) return null;
    // The hashes go with the commit that was out when kb found them. A commit since then: find both again.
    if (checks?.head !== undefined && headOf(checks.head.root) !== checks.head.commit) return null;
    const { note } = buildUpdate(store, given, repo, asOf, auto, confirm, checks);
    let written: { id: string; path: string; op?: string };
    if (!auto) written = { id: note.id, path: store.writeNote(note) };
    else {
      const stored = existing!;
      if (unchanged && !changesContent(note, stored)) throw unchanged(stored.id);
      const before = readFileSync(stored.path);
      const after = Buffer.from(serializeNote(note), "utf8");
      const op = saveReceipt(store, note.id, before, after);
      onReceipt?.(note.id, op);
      writeAtomic(stored.path, after);
      store.track(stored.path);
      written = { id: note.id, path: stored.path, op };
    }
    afterWrite(store, `kb: update ${written.id}`);
    logWrites(store, "update", [written.id], [], from);
    return written;
  });
}

/** The note was checked after the time of `--as-of`, so kb changed nothing. */
export class NewerNoteError extends KbError {
  constructor(
    readonly id: string,
    readonly lastVerified: string,
  ) {
    super(`newer ${id}: the note was checked at ${lastVerified}, after the time of --as-of. Nothing changed.`);
  }
}

/** The note changed after the writer read it, so kb changed nothing. The page answers 409. */
export class ChangedNoteError extends KbError {
  constructor(readonly id: string) {
    super(`${id} changed after this page loaded it. Copy your change, press Esc to see the newer text, then edit again. Nothing was saved.`);
  }
}

/** The scope and the anchors that an update leaves, as one string to compare. */
const anchorsOf = (existing: Note, given: Record<string, unknown>) => `${existing.scope} ${JSON.stringify("anchors" in given ? given.anchors : existing.anchors)}`;

/** What a change of content records of the code: the commit, and the hashes of the anchors. Found before the lock. */
interface AnchorChecks {
  anchors: string;
  commit: string | null;
  hashes?: AnchorHashes;
  /** The checkout and the commit it had out when kb found the hashes of its files now. */
  head?: { root: string; commit: string | null };
}

function anchorChecks(existing: StoredNote, given: Record<string, unknown>, repo: Pick<RepoInfo, "scope" | "head"> & { root?: string | null }, asOf: string | undefined): AnchorChecks | undefined {
  if (!["title", "body", "anchors"].some((key) => key in given)) return undefined;
  // HEAD is read again for each try, so the commit and the hashes of the files come from one moment.
  const now = asOf === undefined && repo.root ? { root: repo.root, commit: headOf(repo.root) } : undefined;
  const commit = asOf === undefined ? (now ? now.commit : repo.head) : commitAt(repo.root ?? null, asOf);
  const anchors = "anchors" in given ? given.anchors : existing.anchors;
  // In the repo of the note, the check saw the files: their hashes go with it.
  const hashes = repo.scope === existing.scope && repo.root ? checkedHashes(anchors, repo.root, asOf === undefined ? undefined : commit) : undefined;
  return { anchors: anchorsOf(existing, given), commit, hashes, ...(now ? { head: now } : {}) };
}

/** The fields of a note that hold what it says and when it loads. */
export const CONTENT_FIELDS = ["title", "body", "kind", "anchors", "triggers", "promoted_to", "supersedes"] as const;

/** The built note says something other than the stored note, or loads at other times. */
const changesContent = (note: Note, existing: Note) => CONTENT_FIELDS.some((field) => JSON.stringify(note[field]) !== JSON.stringify(existing[field]));

/** The note that an update makes: the given fields merged over the active note. Nothing is written. */
function buildUpdate(store: Store, given: Record<string, unknown> & { id: string }, repo: Pick<RepoInfo, "scope" | "head"> & { root?: string | null }, asOf: string | undefined, auto?: { by?: string }, confirm = false, checks?: AnchorChecks): { note: Note; existing: StoredNote } {
  // Only kb sets or ends the mark of a note that no person read: the mark from a writer is left out.
  const { unconfirmed: _mark, unconfirmed_by: _by, rewritten_by_audit: _audit, ...input } = given;
  const existing = store.notes().find((n) => n.id === input.id);
  if (!existing) throw new KbError(`no active note with id "${input.id}"`);
  rejectSecrets({ title: input.title, body: input.body, anchors: input.anchors, triggers: input.triggers }, `the new text of ${existing.id}`);
  const { path: _path, trashed: _trashed, ...stored } = existing;
  // A write that names no triggers keeps them: `stored` has them.
  // Only kb writes the hashes: the ones of the note stay until a check in its repo gives new ones.
  // A note that kb changes by itself is unread again, by the session that changed it. A change by anyone else keeps the mark it has.
  const merged: Record<string, unknown> = { ...stored, ...input, scope: existing.scope, created: existing.created, anchor_hashes: existing.anchor_hashes };
  if (auto) {
    merged.unconfirmed = true;
    merged.unconfirmed_by = auto.by;
  } else if (confirm) {
    delete merged.unconfirmed;
    delete merged.unconfirmed_by;
    delete merged.rewritten_by_audit;
  }
  if ("triggers" in input) merged.triggers = requireTriggers(input.triggers);
  // null ends the mark of a moved note, so sessions get the note again. A note with no mark keeps no rule lines.
  if (input.promoted_to === null) delete merged.promoted_to;
  // Only a change of content says that somebody looked at the fact again. A trigger says when the
  // note loads, not what is true, so new triggers alone verify nothing.
  if (checks) {
    merged.last_verified = asOf ?? nowIso();
    if (repo.scope === existing.scope && checks.commit) merged.verified_at_commit = checks.commit;
    // In the repo of the note, the check saw the files: their hashes go with it. A change from
    // another place (the page, another folder) saw no file, so each anchor keeps the hash it has.
    if (repo.scope === existing.scope && repo.root) merged.anchor_hashes = checks.hashes;
  }
  return { note: validateNote(merged), existing };
}

/**
 * What a writer should look at again in a note that was saved. Never a refusal: the note is
 * stored. A gotcha or a how-to with no trigger and no anchor is one index line at the session
 * start, a title among many, and nothing loads its body. A repo note with no anchor, open work
 * aside, is never compared with the code, so no change of the code marks it. Open work with the
 * scope global is one index line in every repo session: a session shows the next step only for
 * the open work of its own repo. `inRepo` says that the write came from inside a repo. Outside
 * any repo, global is the one scope there is, so open work is right there.
 */
export function noteWarnings(note: Pick<Note, "kind" | "scope" | "body" | "anchors" | "triggers">, inRepo: boolean): string[] {
  const warnings: string[] = [];
  if ((note.kind === "gotcha" || note.kind === "how-to") && note.anchors.length === 0 && !note.triggers?.length) {
    warnings.push(`a ${note.kind} with no trigger and no anchor is only an index line at the session start, and nothing loads its body. Give it "triggers" (cmd:, stop: or err:) or "anchors", or say in your report why it has none.`);
  }
  // Only an anchor ties a note to code. With none, no change of the code can mark the note, and only time sends it to the audit.
  if (note.kind !== "open-work" && note.scope !== "global" && note.anchors.length === 0) {
    warnings.push(`a repo note with no anchor is never compared with the code: when the code changes, nothing marks the note. Give it "anchors" on the files the fact depends on, or say in your report why no file fits.`);
  }
  if (note.kind === "open-work" && note.scope === "global" && inRepo) {
    warnings.push(`open work belongs to a repo. With the scope global it is one index line in every repo session, and none shows its next step. Trash this note and save it in the repo of the work, with "scope": "repo".`);
  }
  const chars = note.body.trim().length;
  if (chars > BODY_CHARS) warnings.push(`the body has ${chars} characters, not counting the spaces and newlines at its ends, which kb removes. A trigger loads at most ${BODY_CHARS}, and cuts the rest. Keep the fact, why it matters, and how to apply it.`);
  return warnings;
}

/** The session wrote this unconfirmed note itself, so it cannot confirm it. */
export const ownWrite = (note: Note, session: string | undefined) => note.unconfirmed === true && note.unconfirmed_by !== undefined && note.unconfirmed_by === session;

/**
 * End the mark of the active notes among `ids` that kb wrote by itself. Nothing else of a note
 * changes. A note that `session` wrote keeps the mark. Returns the ids of those notes.
 */
export function confirmNotes(store: Store, ids: string[], session: string | undefined): string[] {
  // The write is the note as kb read it, so the read is under the lock too: an edit in between would be lost.
  return underLock(store, "confirm notes", () => {
    const marked = store.notes().filter((n) => ids.includes(n.id) && (n.unconfirmed || n.rewritten_by_audit));
    const own = marked.filter((n) => ownWrite(n, session));
    const confirmed = marked.filter((n) => !own.includes(n));
    if (confirmed.length > 0) {
      // A helped verdict also ends the mark of a note that the automatic audit rewrote.
      for (const { path: _path, trashed: _trashed, unconfirmed: _mark, unconfirmed_by: _by, rewritten_by_audit: _audit, ...note } of confirmed) store.writeNote(note);
      afterWrite(store, `kb: confirm ${confirmed.map((n) => n.id).join(" ")}`);
    }
    return own.map((n) => n.id);
  });
}

/**
 * `kb verdict`: record a verdict of each note among `ids`, active or in the trash. A helped verdict also confirms the note
 * (confirmNotes). Its log and its confirm run in one hold of the store's lock: a verdict that cannot get the lock logs nothing.
 * The log comes first, so a log that fails confirms nothing.
 */
export function recordVerdict(store: Store, verdict: string | undefined, ids: string[], session: string | undefined): { notes: string[]; unknown: string[]; kept: string[] } {
  if (verdict && !VERDICTS.includes(verdict as Verdict)) throw new KbError(`unknown verdict "${verdict}". It takes ${VERDICTS.slice(0, -1).join(", ")} or ${VERDICTS[VERDICTS.length - 1]}.`);
  if (!verdict || ids.length === 0) throw new KbError(`usage: kb verdict <${VERDICTS.join("|")}> <id>...`);
  const record = () => {
    // A session may judge a note that it trashed a moment ago, for example a note that was wrong.
    const known = new Set([...store.notes(), ...store.notes({ trashed: true })].map((n) => n.id));
    const notes = [...new Set(ids.filter((id) => known.has(id)))];
    const unknown = ids.filter((id) => !known.has(id));
    if (notes.length === 0) throw new KbError(`no note with id: ${unknown.join(", ")}`);
    // "not-needed" says that a trigger loaded a note for nothing. A note that every session gets at
    // its start has no bearing on most sessions, so three of them would send it to the audit.
    if (verdict === "not-needed" && session !== undefined) {
      const fired = new Set(readLog(store, { session }).flatMap((event) => (event.ev === "fire" ? [event.note] : [])));
      const never = notes.filter((id) => !fired.has(id));
      if (never.length > 0) {
        throw new KbError(`not-needed is only for a note that a trigger loaded in the session: "fired" in \`kb log --session\`. Session ${session} has no fire of: ${never.join(", ")}. A note from the session start gets helped, wrong or no verdict. Nothing was recorded.`);
      }
    }
    // The log is all a verdict writes, so here a log that fails is an error.
    // It also tells `kb stale` that its count is old now.
    if (!recordVerdicts(store, notes.map((note) => ({ ev: "verdict" as const, note, verdict: verdict as Verdict })))) throw new KbError("the verdict was not recorded: kb could not write its log");
    // A note that helped is confirmed: a note that kb wrote by itself loads in the index from now on.
    // The session that wrote the note cannot confirm it: it reads its own write back.
    const kept = verdict === "helped" ? confirmNotes(store, notes, session) : [];
    return { notes, unknown, kept };
  };
  // Only a helped verdict writes notes. Another verdict writes only the log, and needs no lock.
  return verdict === "helped" ? underLock(store, "record the verdict", record) : record();
}

/**
 * `kb verify`: record a check now of each note that `find` gives, in the repo at `repo`. kb calls `find` before the lock,
 * to hash the anchors (git, which may be slow) at the commit that is out then, and again under the lock, to write each
 * note. A note that changed after the first read is refused: kb records no check of a text that it did not see. When the
 * checkout has another commit out under the lock, kb finds the commit and the hashes again. A note that `session` wrote by
 * itself is kept as it is. Returns the commit that kb saved with each check.
 */
export function verifyNotes(store: Store, find: () => StoredNote[], repo: Pick<RepoInfo, "head" | "root">, session: string | undefined): { ids: string[]; kept: string[]; commit: string | null } {
  // The text of each note when kb first read it. A note is checked as it was then, or not at all.
  let seen: Map<string, string> | undefined;
  const prepare = () => {
    const notes = find();
    seen ??= new Map(notes.map((note) => [note.id, noteRev(note)]));
    // HEAD before the hashes: when it is the same under the lock, the hashes are of files that the commit had out.
    const head = repo.root ? headOf(repo.root) : repo.head;
    const hashes = new Map(notes.filter((note) => !ownWrite(note, session)).map((note) => [note.id, note.scope !== "global" && repo.root ? checkedHashes(note.anchors, repo.root) : undefined]));
    return { head, hashes };
  };
  return underLockPrepared(store, "verify the notes", prepare, ({ head, hashes }) => {
    const notes = find();
    const changed = notes.filter((note) => noteRev(note) !== seen!.get(note.id)).map((note) => note.id);
    if (changed.length > 0) throw new KbError(`${changed.join(", ")} changed while kb verified ${changed.length === 1 ? "it" : "them"}. Nothing was written. Read ${changed.length === 1 ? "it" : "them"} again, then run kb verify again.`);
    if (repo.root && headOf(repo.root) !== head) return null;
    // The time of the check is after kb read the notes under the lock.
    const now = nowIso();
    const kept: string[] = [];
    const ids: string[] = [];
    for (const { path: _path, trashed: _trashed, ...note } of notes) {
      // The session that wrote a note by itself cannot check its own write. A check would also change
      // the bytes, and then the undo of the write refuses. So kb writes nothing to that note.
      if (ownWrite(note, session)) {
        kept.push(note.id);
        continue;
      }
      note.last_verified = now;
      if (note.scope !== "global" && head) note.verified_at_commit = head;
      // The check saw the files as they are now, so the note takes their hashes. This ends the mark of a changed file.
      if (note.scope !== "global" && repo.root) note.anchor_hashes = hashes.get(note.id);
      // A check of the note confirms a note that kb wrote by itself: it loads in the index from now on.
      delete note.unconfirmed;
      delete note.unconfirmed_by;
      delete note.rewritten_by_audit;
      store.writeNote(note);
      ids.push(note.id);
    }
    if (ids.length > 0) {
      afterWrite(store, `kb: verify ${ids.join(" ")}`);
      logWrites(store, "verify", ids);
    }
    return { ids, kept, commit: head };
  });
}

/**
 * Move notes between notes/ and trash/. The trash is the normal way to retire a note: it can
 * come back until the trash clears it, `trashDays` after it went there.
 */
export function moveNotes(store: Store, ids: string[], toTrash: boolean): string[] {
  // A move writes the note as it read it, so the read is under the lock too: an edit in between would be lost.
  return underLock(store, toTrash ? "trash notes" : "restore notes", () => {
    // Two words can name one note. Every note is checked before the first one moves.
    const unique = [...new Set(ids)];
    const notes = unique.map((id) => {
      const note = requireNote(store, id);
      if (note.trashed === toTrash) throw new KbError(`${id} is already ${toTrash ? "in the trash" : "active"}`);
      return note;
    });
    const moved: string[] = [];
    for (const note of notes) {
      store.move(note, toTrash, nowIso());
      moved.push(note.id);
    }
    afterWrite(store, `kb: ${toTrash ? "trash" : "restore"} ${moved.join(" ")}`);
    logWrites(store, toTrash ? "trash" : "restore", moved);
    return moved;
  });
}

/**
 * Remove the notes that `find` gives, for good. The lookup and the removal run under the store's lock:
 * an Apply that holds it writes from a plan of the notes, and would put back a file that went in between.
 */
function removeNotes(store: Store, find: () => StoredNote[], message: (notes: StoredNote[]) => string): string[] {
  return underLock(store, "delete notes", () => {
    const notes = find();
    if (notes.length === 0) return [];
    for (const note of notes) store.remove(note);
    const deleted = notes.map((n) => n.id);
    afterWrite(store, message(notes));
    logWrites(store, "delete", deleted);
    return deleted;
  });
}

/**
 * Remove notes for good, active or in the trash. For a note the user wants gone now, not for
 * finished work, which goes to the trash. Every id is checked before the first file goes.
 */
export function deleteNotes(store: Store, ids: string[]): string[] {
  return removeNotes(
    store,
    () => [...new Set(ids)].map((id) => requireNote(store, id)),
    (notes) => `kb: delete ${notes.map((n) => n.id).join(" ")}`,
  );
}

/** Remove one note for good, only while it is in the trash. The check runs in the same hold of the lock as the removal. */
export function deleteTrashed(store: Store, id: string): string[] {
  return removeNotes(
    store,
    () => {
      const note = requireNote(store, id);
      if (!note.trashed) throw new KbError(`${id} is not in the trash`);
      return [note];
    },
    () => `kb: delete ${id}`,
  );
}

/**
 * Write a new note and commit it, in one hold of the store's lock: a sync that commits in between would take the
 * file as its own. `before` runs under the lock before the write, as the list of a recovery. An id that another
 * kb command saved since kb chose it is refused, and nothing is written.
 */
export function createNote(store: Store, note: Note, { before, from, shown = [] }: { before?: () => void; from?: string; shown?: string[] } = {}): string {
  return underLock(store, `add ${note.id}`, () => {
    if (store.find(note.id)) throw new KbError(`another kb command saved a note with the id ${note.id} a moment ago. Nothing was written. Run kb add again.`);
    before?.();
    const path = store.writeNote(note);
    afterWrite(store, `kb: add ${note.id}`);
    logWrites(store, "add", [note.id], shown, from);
    return path;
  });
}

/** Remove every note in the trash for good, or only the notes of one scope. */
export function emptyTrash(store: Store, scope?: string): string[] {
  return removeNotes(
    store,
    () => store.notes({ trashed: true }).filter((n) => scope === undefined || n.scope === scope),
    (notes) => (scope === undefined ? `kb: empty the trash (${notes.length})` : `kb: empty the trash of ${scope} (${notes.length})`),
  );
}

// ---- a project: every note of one repo scope ----

/** A project is the notes of one repo. "global" is not a project, so no project command can touch it. */
function requireProject(store: Store, scope: string): void {
  if (scope === "global") throw new KbError("\"global\" is not a project. Trash or delete its notes by id.");
  if (![...store.notes(), ...store.notes({ trashed: true })].some((n) => n.scope === scope)) {
    throw new KbError(`no notes have the scope "${scope}". Pass the exact repo id, as \`kb list\` shows it.`);
  }
}

/**
 * Move every active note of a project to the trash, in one commit. They share one trashed_at, so
 * `restoreProject` brings back this move and no note that went to the trash before it.
 * Every target is checked before the first file moves.
 */
export function trashProject(store: Store, scope: string): string[] {
  return underLock(store, `trash the project ${scope}`, () => {
    requireProject(store, scope);
    const notes = store.notes().filter((n) => n.scope === scope);
    if (notes.length === 0) throw new KbError(`${scope} has no active notes. Its notes are in the trash already.`);
    for (const note of notes) {
      if (existsSync(store.notePath(note, true))) throw new KbError(`cannot move ${note.id}: the trash has a note with that id`);
    }
    const at = nowIso();
    for (const note of notes) store.move(note, true, at);
    const ids = notes.map((n) => n.id).sort();
    afterWrite(store, `kb: trash the project ${scope} (${ids.length})`);
    logWrites(store, "trash", ids);
    return ids;
  });
}

/** Bring back the notes of a project that went to the trash last, together. */
export function restoreProject(store: Store, scope: string): string[] {
  return underLock(store, `restore the project ${scope}`, () => {
    requireProject(store, scope);
    const trashed = store.notes({ trashed: true }).filter((n) => n.scope === scope);
    if (trashed.length === 0) throw new KbError(`${scope} has no notes in the trash`);
    const last = trashed.map((n) => n.trashed_at ?? "").sort().at(-1);
    const notes = trashed.filter((n) => (n.trashed_at ?? "") === last);
    for (const note of notes) {
      if (existsSync(store.notePath(note))) throw new KbError(`cannot restore ${note.id}: an active note has that id`);
    }
    for (const note of notes) store.move(note, false, nowIso());
    const ids = notes.map((n) => n.id).sort();
    afterWrite(store, `kb: restore the project ${scope} (${ids.length})`);
    logWrites(store, "restore", ids);
    return ids;
  });
}

export interface ScopeMove {
  from: string;
  to: string;
  /** The ids of the active notes that move. */
  notes: string[];
  /** The ids of the notes in the trash that move. */
  trashed: string[];
}

/** The notes of the old scope, active and in the trash, when the pair of scopes can be a move. Throws when it cannot. */
export function checkMove(store: Store, from: string, to: string): { active: StoredNote[]; trashed: StoredNote[] } {
  if (from === "global") throw new KbError("\"global\" has no repo id to move. Move a repo's notes with `kb scope move <old repo id> <new repo id>`.");
  if (to === "global") throw new KbError("`kb scope move` needs a repo id as the new scope, and cannot make notes global. Save a global note with `kb add` and \"scope\": \"global\", then trash the old one.");
  if (!isValidScope(to)) throw new KbError(`"${to}" is not a repo id. A repo id is host/owner/name, as \`kb scope\` prints it.`);
  if (from === to) throw new KbError(`${from} is the scope already`);
  const active = store.notes().filter((n) => n.scope === from);
  const trashed = store.notes({ trashed: true }).filter((n) => n.scope === from);
  if (active.length + trashed.length === 0) throw new KbError(`no notes have the scope "${from}". Pass the exact repo id, as \`kb list\` shows it.`);
  return { active, trashed };
}

/**
 * Give every note of one scope, active and in the trash, another scope, in one commit. For a repo
 * whose id changed: it got a remote, or the remote moved. Every target is checked before the first
 * file is written, and a note that is there already stops the move. The new files are written
 * first and the old ones removed after, so a failure leaves the old scope whole: what was written
 * is removed again. The checkout that the old scope names is the new scope's now. With `dryRun`,
 * nothing is written.
 */
export function moveScope(store: Store, from: string, to: string, dryRun = false): ScopeMove {
  // A dry run writes nothing. A move writes each note as it read it, so the read is under the lock too.
  return dryRun ? moveScopeNow(store, from, to, true) : underLock(store, `move the scope ${from}`, () => moveScopeNow(store, from, to, false));
}

function moveScopeNow(store: Store, from: string, to: string, dryRun: boolean): ScopeMove {
  const { active, trashed } = checkMove(store, from, to);
  for (const note of [...active, ...trashed]) {
    for (const inTrash of [false, true]) {
      if (existsSync(store.notePath({ scope: to, id: note.id }, inTrash))) throw new KbError(`cannot move ${note.id}: ${to} has a note with that id${inTrash ? " in the trash" : ""}. Nothing moved.`);
    }
  }
  const result = { from, to, notes: active.map((n) => n.id).sort(), trashed: trashed.map((n) => n.id).sort() };
  if (dryRun) return result;
  const all = [...active, ...trashed];
  const written: { path: string; trashed: boolean }[] = [];
  try {
    for (const note of all) {
      const { path: _path, trashed: inTrash, ...rest } = note;
      written.push({ path: store.writeNote({ ...rest, scope: to }, inTrash), trashed: inTrash });
    }
  } catch (error) {
    for (const { path, trashed: inTrash } of written) {
      rmSync(path, { force: true });
      pruneEmpty(dirname(path), join(store.home, inTrash ? "trash" : "notes"));
    }
    throw error;
  }
  for (const { path, trashed: inTrash } of all) {
    rmSync(path, { force: true });
    store.track(path);
    pruneEmpty(dirname(path), join(store.home, inTrash ? "trash" : "notes"));
  }
  moveRepo(store, from, to);
  afterWrite(store, `kb: move the scope ${from} to ${to} (${all.length})`);
  logWrites(store, "update", [...result.notes, ...result.trashed]);
  return result;
}

/** Remove the folders that a move left empty, up to the root. Git keeps no empty folder, so they would differ per machine. */
function pruneEmpty(dir: string, root: string): void {
  for (let at = dir; at.startsWith(`${root}/`); at = dirname(at)) {
    try {
      if (readdirSync(at).length > 0) return;
      rmdirSync(at);
    } catch {
      return;
    }
  }
}

/** Remove every note of a project for good, active and in the trash. Only when the user wants the project gone now. */
export function deleteProject(store: Store, scope: string): string[] {
  const find = () => {
    requireProject(store, scope);
    return [...store.notes(), ...store.notes({ trashed: true })].filter((n) => n.scope === scope);
  };
  return removeNotes(store, find, (notes) => `kb: delete the project ${scope} (${notes.length})`).sort();
}

const DAY_MS = 86_400_000;

/** When the trash clears a note: `trashDays` after it went there. */
export function clearsAt(trashedAt: string, days: number): string {
  return isoTime(Date.parse(trashedAt) + days * DAY_MS);
}

/**
 * Housekeeping before a command: give a note in the trash with no time one (a file moved there
 * by hand), and delete the notes whose time in the trash is up. One commit, and only when
 * something changed. Returns the ids deleted.
 */
export function tidyTrash(store: Store, now = nowIso()): string[] {
  const days = store.config().trashDays;
  const expired: StoredNote[] = [];
  const trash = store.notes({ trashed: true });
  // The stamp writes under the lock, after kb reads the trash again: a note that another command deleted in between stays deleted.
  const stamp = () => {
    let n = 0;
    for (const note of store.notes({ trashed: true })) {
      if (note.trashed_at) continue;
      const { path, trashed: _trashed, ...rest } = note;
      writeAtomic(path, serializeNote({ ...rest, trashed_at: now }));
      store.track(path);
      n++;
    }
    return n;
  };
  const stamped = trash.some((note) => !note.trashed_at) ? (store.withGitLock(stamp) ?? 0) : 0;
  // A conflict copy waits for the user: it holds an edit that no machine kept.
  for (const note of trash) if (note.trashed_at && !note.conflict_of && clearsAt(note.trashed_at, days) <= now) expired.push(note);
  let cleared: string[] = [];
  if (expired.length > 0) {
    // A note that an unfinished Apply or undo needs stays until an undo finishes it. The check and the delete hold the
    // lock that an Apply holds from its receipt to its last write, so no Apply starts to need a note in between.
    // Under the lock kb reads the trash again: a note restored and trashed again since has a new time there.
    const ids = new Set(expired.map((note) => note.id));
    const going = () => {
      const held = heldInTrash(store);
      return store.notes({ trashed: true }).filter((note) => ids.has(note.id) && !held.has(note.id) && !note.conflict_of && note.trashed_at && clearsAt(note.trashed_at, days) <= now);
    };
    cleared = store.withGitLock(() => removeNotes(store, going, (notes) => `kb: clear ${notes.length} from the trash after ${days} days: ${notes.map((n) => n.id).join(" ")}`)) ?? [];
  }
  if (cleared.length === 0 && stamped > 0) afterWrite(store, "kb: record when trashed notes went to the trash");
  try {
    pruneMemoryBackups(store, days, Date.parse(now)); // the copies of removed memory files age out with the trash
    pruneVersions(store, days, Date.parse(now)); // so do the old texts that `kb revert` takes
    pruneFolder(store, "recovered", days, Date.parse(now)); // and the lists that `kb trash --recovered-from` takes back
  } catch {
    // A copy that cannot go now goes on the next command. It must not stop the trash from clearing.
  }
  // An audit receipt holds the text of the notes that its Apply changed, so it ages out with the trash too.
  dropExpiredReceipts(store);
  return cleared;
}
