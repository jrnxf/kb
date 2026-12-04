// `kb audit undo`: take back the last Apply of a scope. The Apply kept a receipt: for each note it
// changed, the file before and after, with its place (notes/ or trash/). The undo does not look in
// the store's history for the Apply, because a sync can squash or rewrite that commit.
//
// The undo converges, one note at a time. A note that is as the Apply left it goes back. A note
// that is as it was before the Apply is done. A note in any other state changed since the Apply:
// the undo leaves it and names it. So a crash at any point leaves each file before or after, and
// the next undo finishes the job. A sync may commit half an undo in between. That is fine too.
// The undo finds each note by its id, in every scope and in the trash, so a renamed file is found.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { type Applied, type AppliedNote, type NoteFile, canUndo, readAll, refuseGitBusy, underLock, writeAll } from "./audit.ts";
import { unsplice } from "./instructions.ts";
import { KbError } from "./note.ts";
import { type Store, type StoredNote, writeAtomic } from "./store.ts";
import type { AuditUndone, UndoOutcome } from "./wire.ts";
import { afterWrite, logWrites, nowIso } from "./write.ts";

/** The page asked to undo an Apply that is not the last one of the scope. The server answers 409. */
export class StaleApplyError extends KbError {}

/** The receipt once it is used: it keeps no note text, so the notes of the Apply do not stay in the audits file. */
const used = (applied: Applied, undone: AuditUndone): Applied => ({ id: applied.id, at: applied.at, wrote: applied.wrote, notes: [], undone });

const inTrash = (state: NoteFile) => state.path.startsWith(`trash${sep}`);

/** True when the file is at that state: the same place and the same bytes. */
const isAt = (file: StoredNote, state: NoteFile) => file.trashed === inTrash(state) && readFileSync(file.path, "utf8") === state.text;

export function undoAudit(store: Store, scope: string, applyId?: string): UndoOutcome {
  return underLock(store, `undo the Apply of ${scope}`, () => undoLocked(store, scope, applyId));
}

function undoLocked(store: Store, scope: string, applyId?: string): UndoOutcome {
  const all = readAll(store);
  const audit = all[scope];
  const applied = audit?.applied;
  const nothing = (reason: string): UndoOutcome => ({ status: "nothing", scope, reason });
  if (!audit || !applied) return nothing(`nothing to undo for ${scope}: kb has no Apply of its audit to take back`);
  if (applyId !== undefined && applyId !== applied.id) throw new StaleApplyError(`the Apply that this page shows is not the last Apply of ${scope}. Reload the page.`);
  if (applied.undone) return nothing(`nothing to undo for ${scope}: the last Apply was taken back at ${applied.undone.at}`);
  if (!canUndo(applied)) return nothing(`nothing to undo for ${scope}: the last Apply, at ${applied.at}, changed no note`);
  refuseGitBusy(store, `undo the Apply of ${scope}`);

  const byId = new Map<string, StoredNote[]>();
  for (const file of [...store.notes(), ...store.notes({ trashed: true })]) byId.set(file.id, [...(byId.get(file.id) ?? []), file]);
  const undone: AuditUndone = { at: nowIso(), notes: [], kept: [] };
  const restored: string[] = [];
  const updated: string[] = [];
  let wrote = false;
  const write = (path: string, text: string) => {
    writeAtomic(path, text);
    store.track(path);
    wrote = true;
  };
  const remove = (file: StoredNote) => {
    rmSync(file.path, { force: true });
    store.track(file.path);
    wrote = true;
  };

  for (const note of applied.notes) {
    const why = undoNote(store, note, byId.get(note.id) ?? [], write, remove);
    if (why === "done" || why === "back") {
      undone.notes.push(note.id);
      if (why === "back") (inTrash(note.after) && !inTrash(note.before) ? restored : updated).push(note.id);
    } else undone.kept.push({ id: note.id, why });
  }

  // The rules that the Apply added to an instruction file. The store's git does not hold that file.
  const rules = applied.instructions;
  if (rules) {
    const text = existsSync(rules.path) ? readFileSync(rules.path, "utf8") : "";
    const { content, removed, gone, kept } = unsplice(text, rules.splices);
    // A file that the Apply created goes away when nothing else is in it.
    if (existsSync(rules.path) && rules.created && content === "") rmSync(rules.path, { force: true });
    else if (removed > 0) writeFileSync(rules.path, content);
    undone.instructions = { file: rules.name, removed, gone, kept };
  }

  if (wrote) afterWrite(store, `kb: undo the apply of the audit of ${scope}\n\nkb-undo: ${applied.id}`);
  // Every note is as before the Apply now, or it changed since and stays. The receipt is used.
  audit.applied = used(applied, undone);
  writeAll(store, all);
  logWrites(store, "restore", restored);
  logWrites(store, "update", updated);
  return { status: "undone", scope, applied: applied.at, undone };
}

/**
 * Put one note back. `files` are the files that have the note's id now. Returns "back" when it
 * wrote, "done" when the note was as before already, or why it left the note as it is.
 */
function undoNote(store: Store, note: AppliedNote, files: StoredNote[], write: (path: string, text: string) => void, remove: (file: StoredNote) => void): string {
  if (files.length === 0) return "no file has this id now";
  const before = files.filter((file) => isAt(file, note.before));
  const after = files.filter((file) => isAt(file, note.after));
  if (before.length + after.length < files.length) return "changed since the Apply";
  if (before.length > 1 || after.length > 1) return `${files.length} files have this id`;
  if (after.length === 0) return "done";
  // A move that stopped half way left the file before and the file after. The file after goes.
  if (before.length === 1) {
    remove(after[0]!);
    return "back";
  }
  // The note is as the Apply left it. In the same place, it is written where it is now, also when a rename gave it another name.
  if (inTrash(note.before) === inTrash(note.after)) {
    write(after[0]!.path, note.before.text);
    return "back";
  }
  // The Apply moved it. The file before goes back first, then the file after goes: a crash between the two leaves both, never neither.
  const to = join(store.home, note.before.path);
  if (existsSync(to)) return `${note.before.path} is taken`;
  write(to, note.before.text);
  remove(after[0]!);
  return "back";
}

/** The lines `kb audit undo` prints, and the page's message after an undo. */
export function undoText(outcome: UndoOutcome): string {
  if (outcome.status === "nothing") return outcome.reason;
  const { undone, scope } = outcome;
  const back = undone.notes.length;
  const lines = [`undid the Apply of the audit of ${scope} from ${outcome.applied}: ${back === 1 ? "1 note is as it was" : `${back} notes are as they were`}`];
  if (undone.kept.length > 0) {
    lines.push(`kept ${undone.kept.length === 1 ? "1 note" : `${undone.kept.length} notes`} as ${undone.kept.length === 1 ? "it is" : "they are"}, since ${undone.kept.length === 1 ? "it" : "they"} changed after the Apply:`);
    for (const { id, why } of undone.kept) lines.push(`  ${id}: ${why}`);
  }
  if (undone.instructions) {
    const { file, removed, gone, kept } = undone.instructions;
    const parts = [`took out ${removed} ${removed === 1 ? "rule" : "rules"} that the Apply added`];
    if (gone > 0) parts.push(`${gone} ${gone === 1 ? "was" : "were"} not in the file any more`);
    if (kept > 0) parts.push(`left ${kept} that moved or that the file has twice. Check the file.`);
    lines.push(`${file}: ${parts.join(", ")}`);
  }
  return lines.join("\n");
}
