// `kb audit undo`: take back the last Apply of a scope. The Apply kept a receipt: for each note it
// changed, the file before and after. The undo does not look in the store's history for the Apply,
// because a sync can squash or rewrite that commit. It works per note, in memory first.
//
// The undo holds the store's lock from the first read to the last write, so a second undo, a new
// Apply, a new proposal and a sync wait for it. A note write of another command does not take that
// lock, so a file that changed since the undo read it stops the undo before its first write. It finds each note by its id, in any scope and in the trash, so a
// note that the user moved or renamed since is still found. A note that no file has, or that two
// files have, stops the undo before any write.
//
// For each note, kb takes a three-way merge of text: the note as it is now, with the text after the
// Apply as the base and the text before the Apply as the other side. A later edit in another part of
// the note merges. An overlapping edit stops the undo with an error that names the notes, and
// nothing is written. kb never picks a side. Only the lines of a note's last check and its trash
// time can differ in both versions: a later kb write sets them, so the later lines stay. That
// retry writes the front matter again from data, so it runs only when all three texts are what kb
// itself writes: a comment or a style that the user added would be lost.
//
// A path with a change that is not committed (staged, unstaged or new) stops the undo: the commit
// would take the change, or the undo would write over it. The commit is made from a temporary
// index with only the paths of the undo, so work that the user staged stays staged. A journal in
// .state/ names every file before the first write, so a process that stops half way is settled by
// the next Apply or undo: its files go back, or, when its commit exists, its receipt is marked.

import { existsSync, readFileSync, rmSync, mkdtempSync, writeFileSync, accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Journal, type JournalFile, clearJournal, perform } from "./audit-journal.ts";
import { type AppliedNote, type Final, canUndo, exclusive, readAll, settle, uncommitted } from "./audit.ts";
import { unsplice } from "./instructions.ts";
import { KbError, type Note, parseNote, serializeNote } from "./note.ts";
import { type Store, type StoredNote, git } from "./store.ts";
import { kickSync } from "./sync.ts";
import type { AuditUndone, UndoOutcome } from "./wire.ts";
import { logWrites, nowIso } from "./write.ts";

/** The page asked to undo an Apply that is not the last one of the scope. The server answers 409. */
export class StaleApplyError extends KbError {}

/** The lines that a later kb write sets next to the marks of the Apply: the last check of the note, and the time a trash moved it. */
const LATER = ["last_verified", "verified_at_commit", "anchor_hashes", "trashed_at"] as const;

/** The state of git that stops an undo: a merge, a rebase or a revert that waits for the user. */
const OPERATIONS = ["MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply"];

/** A merge of three texts with `git merge-file`. Returns the merged text, or undefined when the changes overlap. */
function merge3(store: Store, current: string, base: string, other: string): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), "kb-undo-"));
  try {
    const [a, b, c] = ["current", "base", "other"].map((name) => join(dir, name)) as [string, string, string];
    writeFileSync(a, current);
    writeFileSync(b, base);
    writeFileSync(c, other);
    const merged = Bun.spawnSync(["git", "-C", store.home, "merge-file", "-p", a, b, c], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: process.env });
    return merged.exitCode === 0 ? merged.stdout.toString() : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** True when kb writes this text back byte for byte after it reads it. */
function roundTrips(text: string): boolean {
  try {
    return serializeNote(parseNote(text)) === text;
  } catch {
    return false;
  }
}

/**
 * The text that the undo writes for a note, or undefined when the changes overlap. A later check of
 * the note stays: when only those lines make the conflict, the merge runs again with the later lines
 * in all three texts. A later trash time stays only when the note stays in the trash. A note that
 * leaves the trash gets no trash time.
 */
function mergeNote(store: Store, current: string, applied: AppliedNote, staysInTrash: boolean): string | undefined {
  if (current === applied.before.text) return current;
  if (current === applied.after.text) return applied.before.text;
  const plain = merge3(store, current, applied.after.text, applied.before.text);
  if (plain !== undefined) return plain;
  // The retry writes the front matter again from data. A text that kb would write differently has a style or a comment that it would lose.
  if (![current, applied.after.text, applied.before.text].every(roundTrips)) return undefined;
  let ours: Note, base: Note, other: Note;
  try {
    [ours, base, other] = [current, applied.after.text, applied.before.text].map((text) => parseNote(text)) as [Note, Note, Note];
  } catch {
    return undefined;
  }
  const reset = !staysInTrash && !isDeepStrictEqual(ours.trashed_at, base.trashed_at);
  if (reset) ours = { ...ours, trashed_at: base.trashed_at };
  const later = LATER.filter((key) => (staysInTrash || key !== "trashed_at") && !isDeepStrictEqual(ours[key], base[key]));
  if (later.length === 0 && !reset) return undefined;
  const withLater = (note: Note): string => serializeNote({ ...note, ...Object.fromEntries(later.map((key) => [key, ours[key]])) });
  return merge3(store, serializeNote(ours), withLater(base), withLater(other));
}

export function undoAudit(store: Store, scope: string, applyId?: string): UndoOutcome {
  return exclusive(store, `undo the Apply of ${scope}`, () => undoLocked(store, scope, applyId));
}

function undoLocked(store: Store, scope: string, applyId?: string): UndoOutcome {
  const all = readAll(store);
  const applied = all[scope]?.applied;
  const nothing = (reason: string): UndoOutcome => ({ status: "nothing", scope, reason });
  if (!applied) return nothing(`nothing to undo for ${scope}: kb has no Apply of its audit to take back`);
  if (applyId !== undefined && applyId !== applied.id) {
    throw new StaleApplyError(`the Apply that this page shows is not the last Apply of ${scope}. Reload the page.`);
  }
  if (applied.undone) return nothing(`nothing to undo for ${scope}: the last Apply was taken back at ${applied.undone.at}`);
  if (!canUndo(applied)) return nothing(`nothing to undo for ${scope}: the last Apply, at ${applied.at}, changed no note`);

  // A merge, a rebase or a revert that waits for the user holds files that an undo must not touch.
  if (store.isGitRepo()) {
    const busy = OPERATIONS.find((name) => {
      const path = git(store.home, "rev-parse", "--git-path", name).out;
      return path !== "" && existsSync(resolve(store.home, path));
    });
    if (busy) throw new KbError(`cannot undo the Apply of ${scope}: git has an operation in progress in the store (${busy}). Finish or abort it, then undo again.`);
  }

  // Find each note by its id, in every scope and in the trash. A path in the receipt is where the note was, not where it is.
  const stored = [...store.notes(), ...store.notes({ trashed: true })];
  const rel = (path: string) => relative(store.home, path);
  const found = new Map<string, StoredNote>();
  const lost: string[] = [];
  for (const note of applied.notes) {
    const matches = stored.filter((each) => each.id === note.id);
    if (matches.length === 1) found.set(note.id, matches[0]!);
    else if (matches.length > 1) lost.push(`${note.id} (${matches.length} files have that id: ${matches.map((each) => rel(each.path)).join(", ")})`);
    else {
      // A file at the old place that kb cannot read is not a note that is missing.
      const unread = [note.before.path, note.after.path].find((path) => existsSync(join(store.home, path)));
      lost.push(unread ? `${note.id} (${unread} does not parse)` : `${note.id} (no file has that id)`);
    }
  }
  if (lost.length > 0) throw new KbError(`cannot undo the Apply of ${scope}: ${lost.join("; ")}. Nothing changed. Fix ${lost.length === 1 ? "that note" : "those notes"} by hand.`);

  // Plan every file in memory. Nothing is written before every note merges.
  const files: JournalFile[] = [];
  const restored = new Set<string>();
  const conflicts: string[] = [];
  const planned: string[] = [];
  for (const note of applied.notes) {
    const now = found.get(note.id)!;
    const current = readFileSync(now.path, "utf8");
    planned.push(now.path);
    const moved = note.before.path !== note.after.path;
    if (moved && now.trashed) {
      // The Apply moved the note to the trash. It goes back to the notes of the scope where it is now.
      const to = store.notePath(now, false);
      const text = mergeNote(store, current, note, false);
      if (existsSync(to)) conflicts.push(`${note.id} (${rel(to)} is taken)`);
      else if (text === undefined) conflicts.push(note.id);
      else {
        planned.push(to);
        files.push({ path: rel(to), before: null, after: text }, { path: rel(now.path), before: current, after: null });
        restored.add(note.id);
      }
      continue;
    }
    // The note is where it is: rewritten by the Apply, or put back by the user since.
    const text = mergeNote(store, current, note, now.trashed);
    if (text === undefined) conflicts.push(note.id);
    else if (text !== current) files.push({ path: rel(now.path), before: current, after: text });
  }
  if (conflicts.length > 0) {
    throw new KbError(`cannot undo the Apply of ${scope}: ${conflicts.join(", ")} changed after the Apply, and the two changes overlap. Nothing changed. Edit ${conflicts.length === 1 ? "that note" : "those notes"} by hand.`);
  }
  // A change that is not committed stays out of the undo: the commit would take it, or a write would cover it.
  const dirty = uncommitted(store, planned);
  if (dirty.length > 0) throw new KbError(`cannot undo the Apply of ${scope}: ${dirty.join(", ")} ${dirty.length === 1 ? "has" : "have"} a change that is not committed yet. Run kb sync, then undo again. Nothing changed.`);

  // The rules of an instruction file that the Apply added. An edit around them does not matter. A rule that was edited, moved or removed stays as it is.
  const undone: AuditUndone = { at: nowIso(), notes: applied.notes.map((note) => note.id) };
  const instructions = applied.instructions;
  let instruction: Journal["instruction"];
  if (instructions) {
    let removed = 0;
    let left = instructions.splices.length;
    if (existsSync(instructions.path)) {
      // Check the file before the first write: a path that is no file, or that kb cannot write, would fail after the notes changed.
      if (!statSync(instructions.path).isFile()) throw new KbError(`cannot undo the Apply of ${scope}: ${instructions.name} is not a file now, so kb cannot take out the lines the Apply added to it. Nothing changed.`);
      try {
        accessSync(instructions.path, constants.W_OK);
      } catch {
        throw new KbError(`cannot undo the Apply of ${scope}: kb cannot write ${instructions.name}, so it cannot take out the lines the Apply added to it. Nothing changed.`);
      }
      const text = readFileSync(instructions.path, "utf8");
      const result = unsplice(text, instructions.splices);
      ({ undone: removed, left } = result);
      // A file the Apply created goes away when nothing else is in it.
      if (instructions.created && result.content === "") instruction = { path: instructions.path, before: text, after: null };
      else if (removed > 0) instruction = { path: instructions.path, before: text, after: result.content };
    }
    undone.instructions = { file: instructions.name, removed, left };
  }

  const final: Final = { kind: "undo", scope, id: applied.id, undone };
  let committed = false;
  if (files.length > 0 || instruction) {
    const trailer = `kb-undo: ${applied.id}`;
    const journal: Journal<Final> = { trailer, phase: "planned", files, ...(instruction ? { instruction } : {}), final };
    try {
      ({ committed } = perform(store, journal, `kb: undo the apply of the audit of ${scope}\n\n${trailer}`));
    } catch (error) {
      throw new KbError(`cannot undo the Apply of ${scope}: ${(error as Error).message}\nNothing changed. The undo can run again.`);
    }
  }
  // The receipt counts as used only now, with the commit in the history. It then holds no text.
  settle(store, final);
  clearJournal(store);
  if (committed) kickSync(store);
  logWrites(store, "restore", undone.notes.filter((id) => restored.has(id)));
  logWrites(store, "update", undone.notes.filter((id) => !restored.has(id)));
  return { status: "undone", scope, applied: applied.at, undone };
}

/** The lines `kb audit undo` prints, and the page's message after an undo. */
export function undoText(outcome: UndoOutcome): string {
  if (outcome.status === "nothing") return outcome.reason;
  const { undone, scope } = outcome;
  const lines = [`undid the Apply of the audit of ${scope} from ${outcome.applied}: ${undone.notes.length === 1 ? "1 note is as it was" : `${undone.notes.length} notes are as they were`}`];
  if (undone.instructions) {
    const { file, removed, left } = undone.instructions;
    lines.push(`${file}: took out ${removed} ${removed === 1 ? "rule" : "rules"} that the Apply added${left > 0 ? `, and left ${left} that changed or went since. Check the file.` : ""}`);
  }
  return lines.join("\n");
}
