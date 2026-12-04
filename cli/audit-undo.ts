// `kb audit undo`: take back the last Apply of a scope. The Apply made one commit in the store, so the
// undo is one revert commit, which can be undone too. The Apply may also have added lines to an
// instruction file. The store's git does not hold that file, so the audit recorded the lines, and
// the undo takes them out again.
//
// A later change to a note the Apply changed can stop the undo. kb takes the merge git makes and
// nothing more: when git finds a conflict in a note, the undo stops, the store is as it was, and the
// error names the notes. kb never picks a side for a note. Only the lines of a note's last check
// differ: every kb write of a note sets them, so the later check stays, and git merges the rest.

import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canUndo, findApplyCommit, readAll, writeAll } from "./audit.ts";
import { unsplice } from "./instructions.ts";
import { KbError, type Note, parseNote, serializeNote } from "./note.ts";
import { type Store, git } from "./store.ts";
import type { AuditUndone, UndoOutcome } from "./wire.ts";
import { afterWrite, logWrites, nowIso } from "./write.ts";

/** A path of the store that holds a note. Every other file an Apply commits is generated, so a revert never takes it back. */
const isNote = (path: string) => path.startsWith("notes/") || path.startsWith("trash/");

/** The lines that say when and at what commit a note was last checked. The Apply sets them, and so does every later kb write of the note. */
const CHECK = ["last_verified", "verified_at_commit", "anchor_hashes"] as const;

/**
 * Merge a note in conflict again, with the check of the later write in all three versions. The
 * later write checked the note after the Apply, so its check stays. Returns false when the rest of
 * the note still conflicts, or when the conflict is not in the check lines.
 */
function mergeKeepingCheck(store: Store, path: string): boolean {
  let base: Note, ours: Note, theirs: Note;
  try {
    // A revert stages the Apply as 1, HEAD as 2 and the state before the Apply as 3.
    [base, ours, theirs] = [1, 2, 3].map((stage) => {
      const shown = git(store.home, "show", `:${stage}:${path}`);
      if (!shown.ok) throw new KbError(`no stage ${stage}`);
      return parseNote(shown.out);
    }) as [Note, Note, Note];
  } catch {
    return false;
  }
  const later = CHECK.filter((key) => !isDeepStrictEqual(ours[key], base[key]));
  if (later.length === 0) return false;
  const withLater = (note: Note): Note => ({ ...note, ...Object.fromEntries(later.map((key) => [key, ours[key]])) });
  const dir = mkdtempSync(join(tmpdir(), "kb-undo-"));
  try {
    const [current, original, other] = ["ours", "base", "theirs"].map((name) => join(dir, name));
    writeFileSync(current!, serializeNote(ours));
    writeFileSync(original!, serializeNote(withLater(base)));
    writeFileSync(other!, serializeNote(withLater(theirs)));
    if (!git(store.home, "merge-file", current!, original!, other!).ok) return false;
    writeFileSync(join(store.home, path), readFileSync(current!));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return git(store.home, "add", "--", `:(literal)${path}`).ok;
}

export function undoAudit(store: Store, scope: string): UndoOutcome {
  const all = readAll(store);
  const audit = all[scope];
  const applied = audit?.applied;
  const nothing = (reason: string): UndoOutcome => ({ status: "nothing", scope, reason });
  if (!applied) return nothing(`nothing to undo for ${scope}: kb has no Apply of its audit to take back`);
  if (applied.undone) return nothing(`nothing to undo for ${scope}: the last Apply was taken back at ${applied.undone.at}`);
  if (!canUndo(applied)) return nothing(`nothing to undo for ${scope}: the last Apply, at ${applied.at}, changed no note`);

  const commit = findApplyCommit(store, scope, applied.at);
  if (!commit) {
    throw new KbError(`cannot undo the Apply of ${scope} at ${applied.at}: its commit is not in the history of the store. Autocommit may be off, or the history was rewritten. Undo it by hand with git in the store.`);
  }

  // Check what can fail before the first change: a note changed and not committed yet, or an instruction file kb cannot write.
  const listed = git(store.home, "diff-tree", "-r", "--no-commit-id", "--name-only", "--no-renames", "-z", commit);
  if (!listed.ok) throw new KbError(`cannot read the commit ${commit.slice(0, 7)} of the Apply of ${scope}`);
  const files = listed.out.split("\0").filter(Boolean);
  const notes = files.filter(isNote);
  const dirty = git(store.home, "status", "--porcelain", "--untracked-files=all", "--", ...notes.map((path) => `:(literal)${path}`)).out;
  if (dirty) throw new KbError(`cannot undo the Apply of ${scope}: ${dirty.split("\n").length} of its notes changed since, and the change is not committed yet. Run kb sync, then undo again.`);
  const instructions = applied.instructions;
  if (instructions && existsSync(instructions.path)) {
    try {
      accessSync(instructions.path, constants.W_OK);
    } catch {
      throw new KbError(`cannot write ${instructions.name}, so kb cannot take out the lines the Apply added to it`);
    }
  }

  const reverted = store.withGitLock(() => {
    const step = git(store.home, "revert", "--no-commit", commit);
    if (!step.ok) {
      const conflicts = git(store.home, "diff", "--name-only", "--diff-filter=U").out.split("\n").filter(Boolean);
      const unmerged = conflicts.filter(isNote).filter((path) => !mergeKeepingCheck(store, path));
      if (unmerged.length > 0) {
        git(store.home, "revert", "--abort");
        return unmerged;
      }
      // A conflict in a generated file only: the next step takes the file as it is.
      if (conflicts.length === 0) {
        git(store.home, "revert", "--abort");
        throw new KbError(`git could not revert the Apply of ${scope} (${commit.slice(0, 7)}):\n${step.out || "no output"}`);
      }
    }
    // The Apply committed generated files too: the index of the notes, and now and then the activity roll-up.
    // The revert leaves them as they are. The index is written again below.
    for (const path of files.filter((file) => !isNote(file))) if (git(store.home, "cat-file", "-e", `HEAD:${path}`).ok) git(store.home, "checkout", "HEAD", "--", path);
    git(store.home, "revert", "--quit");
    // The revert staged its changes. kb's own commit takes them from the working files, as for every other write.
    git(store.home, "reset", "-q", "--", ...notes.map((path) => `:(literal)${path}`));
    return [];
  });
  if (reverted === undefined) throw new KbError("a write holds the store's git lock. Try the undo again in a moment.");
  if (reverted.length > 0) {
    throw new KbError(`cannot undo the Apply of ${scope}: ${reverted.join(", ")} changed after the Apply, and git cannot merge the two changes. Nothing changed. Edit the notes by hand, or revert ${commit.slice(0, 7)} with git in the store.`);
  }

  // The lines of an instruction file that the Apply added. An edit around them does not matter. A line that was edited or removed stays as it is.
  const undone: AuditUndone = { at: nowIso(), notes: applied.notes ?? [] };
  if (instructions) {
    let left = instructions.splices.length;
    let removed = 0;
    if (existsSync(instructions.path)) {
      const result = unsplice(readFileSync(instructions.path, "utf8"), instructions.splices);
      ({ undone: removed, left } = result);
      // A file the Apply created goes away when nothing else is in it.
      if (instructions.created && result.content === "") rmSync(instructions.path);
      else if (removed > 0) writeFileSync(instructions.path, result.content);
    }
    undone.instructions = { file: instructions.name, removed, left };
  }

  // Everything the revert changed goes into one commit, with the index of the notes as it is now.
  for (const path of notes) store.track(join(store.home, path));
  afterWrite(store, `kb: undo the apply of the audit of ${scope}`);
  const back = new Set(applied.trashed);
  logWrites(store, "restore", [...back]);
  logWrites(store, "update", undone.notes.filter((id) => !back.has(id)));

  applied.undone = undone;
  writeAll(store, all);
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
