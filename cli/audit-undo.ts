// `kb audit undo`: take back the last Apply of a scope. The Apply kept a receipt: for each note it
// changed, the file before and after. The undo does not look in the store's history for the Apply,
// because a sync can squash or rewrite that commit. It works per note, in memory first.
//
// For each note, kb takes a three-way merge of text: the note as it is now, with the text after the
// Apply as the base and the text before the Apply as the other side. A later edit in another part of
// the note merges. An overlapping edit stops the undo with an error that names the notes, and
// nothing is written. kb never picks a side. Only the lines of a note's last check and its trash
// time can differ in both versions: a later kb write sets them, so the later lines stay.
//
// When every note merges, kb writes all of them and the instruction file, and makes one commit of
// only those paths. When the commit fails, every file goes back as it was, and the receipt stays,
// so the undo can run again. The receipt counts as used only after the commit exists.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, accessSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type AppliedNote, canUndo, readAll, writeAll } from "./audit.ts";
import { unsplice } from "./instructions.ts";
import { rollUp } from "./log.ts";
import { KbError, type Note, parseNote, serializeNote } from "./note.ts";
import { clearStaleCache } from "./stale.ts";
import { type Store, git, writeAtomic } from "./store.ts";
import { kickSync } from "./sync.ts";
import type { AuditUndone, UndoOutcome } from "./wire.ts";
import { logWrites, nowIso, pruneEmpty } from "./write.ts";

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

/** The path of the same note in the other of notes/ and trash/. */
const swapFolder = (path: string) => (path.startsWith("notes/") ? `trash/${path.slice(6)}` : path.startsWith("trash/") ? `notes/${path.slice(6)}` : path);

/** One file that the undo writes, or removes when `text` is undefined. `path` is relative to the store. */
interface Change {
  path: string;
  text?: string;
}

export function undoAudit(store: Store, scope: string, applyId?: string): UndoOutcome {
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

  // Plan every file in memory. Nothing is written before every note merges.
  const read = (path: string) => (existsSync(join(store.home, path)) ? readFileSync(join(store.home, path), "utf8") : undefined);
  const changes: Change[] = [];
  const restored = new Set<string>();
  const conflicts: string[] = [];
  const gone: string[] = [];
  const back: string[] = [];
  for (const note of applied.notes) {
    const { before, after } = note;
    const trashed = before.path !== after.path;
    if (trashed) {
      // The Apply moved the note to the trash. It goes back to its place, unless the user moved it already.
      const inTrash = read(after.path);
      const there = read(before.path);
      if (inTrash !== undefined && there !== undefined) {
        conflicts.push(`${note.id} (${before.path} is taken)`);
      } else if (inTrash !== undefined) {
        const text = mergeNote(store, inTrash, note, false);
        if (text === undefined) conflicts.push(note.id);
        else {
          changes.push({ path: after.path }, { path: before.path, text });
          restored.add(note.id);
        }
      } else if (there !== undefined) {
        const text = mergeNote(store, there, note, false);
        if (text === undefined) conflicts.push(note.id);
        else if (text !== there) changes.push({ path: before.path, text });
      } else {
        // The trash cleared the note after the Apply, and its place is free: the receipt has its text.
        changes.push({ path: before.path, text: before.text });
        restored.add(note.id);
      }
      back.push(note.id);
      continue;
    }
    // The Apply rewrote the note in place. The user may have moved it to the trash since.
    const path = [after.path, swapFolder(after.path)].find((candidate) => read(candidate) !== undefined);
    if (path === undefined) {
      gone.push(note.id);
      continue;
    }
    const current = read(path)!;
    const text = mergeNote(store, current, note, path.startsWith("trash/"));
    if (text === undefined) conflicts.push(note.id);
    else if (text !== current) changes.push({ path, text });
    back.push(note.id);
  }
  if (conflicts.length > 0) {
    throw new KbError(`cannot undo the Apply of ${scope}: ${conflicts.join(", ")} changed after the Apply, and the two changes overlap. Nothing changed. Edit ${conflicts.length === 1 ? "that note" : "those notes"} by hand.`);
  }

  // The lines of an instruction file that the Apply added. An edit around them does not matter. A line that was edited or removed stays as it is.
  const undone: AuditUndone = { at: nowIso(), notes: back, ...(gone.length > 0 ? { gone } : {}) };
  const instructions = applied.instructions;
  let instructionText: string | null | undefined;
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
      const result = unsplice(readFileSync(instructions.path, "utf8"), instructions.splices);
      ({ undone: removed, left } = result);
      // A file the Apply created goes away when nothing else is in it.
      if (instructions.created && result.content === "") instructionText = null;
      else if (removed > 0) instructionText = result.content;
    }
    undone.instructions = { file: instructions.name, removed, left };
  }

  // Write. Every file that changes is saved first, so a failure puts it back.
  const absolute = (path: string) => join(store.home, path);
  const saved = new Map<string, Buffer | null>();
  const save = (path: string) => saved.set(path, existsSync(path) ? readFileSync(path) : null);
  for (const { path } of changes) save(absolute(path));
  if (instructions && instructionText !== undefined) save(instructions.path);
  const putBack = () => {
    for (const [path, content] of [...saved].reverse()) {
      if (content === null) rmSync(path, { force: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
    }
    // Whatever a failed commit staged of these paths leaves the index too.
    if (store.isGitRepo() && changes.length > 0) git(store.home, "reset", "-q", "--", ...changes.map(({ path }) => `:(literal)${path}`));
  };
  const committed = (() => {
    try {
      for (const { path, text } of changes) {
        if (text === undefined) {
          rmSync(absolute(path), { force: true });
          pruneEmpty(dirname(absolute(path)), join(store.home, path.split("/")[0]!));
        } else {
          mkdirSync(dirname(absolute(path)), { recursive: true });
          writeAtomic(absolute(path), text);
        }
        store.track(absolute(path));
      }
      if (instructions && instructionText !== undefined) {
        if (instructionText === null) rmSync(instructions.path);
        else writeFileSync(instructions.path, instructionText);
      }
      store.writeIndex();
      clearStaleCache(store);
      return store.tryCommit(`kb: undo the apply of the audit of ${scope}`);
    } catch (error) {
      putBack();
      throw new KbError(`cannot undo the Apply of ${scope}: ${(error as Error).message}. Nothing changed.`);
    }
  })();
  if (committed.error !== undefined) {
    putBack();
    store.writeIndex();
    throw new KbError(`cannot undo the Apply of ${scope}: git refused the commit.\n${committed.error}\nNothing changed. The undo can run again.`);
  }

  // The receipt counts as used only now, with the commit in the history.
  applied.undone = undone;
  writeAll(store, all);
  if (committed.committed) {
    // The roll-up of the log is due once per day. It goes into its own commit, so a failure above never leaves it half done.
    rollUp(store);
    store.commit("kb: roll up the activity log");
    kickSync(store);
  }
  logWrites(store, "restore", back.filter((id) => restored.has(id)));
  logWrites(store, "update", back.filter((id) => !restored.has(id)));
  return { status: "undone", scope, applied: applied.at, undone };
}

/** The lines `kb audit undo` prints, and the page's message after an undo. */
export function undoText(outcome: UndoOutcome): string {
  if (outcome.status === "nothing") return outcome.reason;
  const { undone, scope } = outcome;
  const lines = [`undid the Apply of the audit of ${scope} from ${outcome.applied}: ${undone.notes.length === 1 ? "1 note is as it was" : `${undone.notes.length} notes are as they were`}`];
  if (undone.gone) lines.push(`${undone.gone.length === 1 ? "1 note is" : `${undone.gone.length} notes are`} gone from the store, so kb left ${undone.gone.length === 1 ? "it" : "them"}: ${undone.gone.join(", ")}`);
  if (undone.instructions) {
    const { file, removed, left } = undone.instructions;
    lines.push(`${file}: took out ${removed} ${removed === 1 ? "rule" : "rules"} that the Apply added${left > 0 ? `, and left ${left} that changed or went since. Check the file.` : ""}`);
  }
  return lines.join("\n");
}
