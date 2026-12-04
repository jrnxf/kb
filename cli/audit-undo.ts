// `kb audit undo`: take back the last Apply of a scope. The Apply kept a receipt: for each note it
// changed, the file before and after, with its place (notes/ or trash/). The undo does not look in
// the store's history for the Apply, because a sync can squash or rewrite that commit.
//
// The undo converges, one note at a time. It reads each file of a note once and sorts it: as the
// Apply found it, as the Apply left it, or other. A note as the Apply left it goes back. A note as
// it was before the Apply is done. A note in any other state changed since the Apply: the undo
// leaves it and names it. Before a write or a delete, the undo reads the file again, and leaves a
// file whose bytes are not the bytes it sorted. So a crash at any point leaves each file before or
// after, and the next undo finishes the job. A sync may commit half an undo in between. That is
// fine too. The undo finds each note by its id, in every scope and in the trash, so a renamed file
// is found.

import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { type Applied, type AppliedNote, type NoteFile, bytesOf, readAll, refuseGitBusy, underLock, writeAll } from "./audit.ts";
import { type Need, type Splice, hasRule, replaceFile, shortPath, unsplice } from "./instructions.ts";
import { KbError } from "./note.ts";
import { type Store, writeAtomic, writeNew } from "./store.ts";
import type { AuditUndone, UndoOutcome } from "./wire.ts";
import { afterWrite, logWrites, nowIso } from "./write.ts";

/** The page asked to undo an Apply that is not the last one of the scope. The server answers 409. */
export class StaleApplyError extends KbError {}

/** The receipt once it is used: it keeps no note text, so the notes of the Apply do not stay in the audits file. */
const used = (applied: Applied, undone: AuditUndone): Applied => ({ id: applied.id, at: applied.at, notes: [], undone });

const inTrash = (state: NoteFile) => state.path.startsWith(`trash${sep}`);

/** A note file: its path, and whether it is in the trash. */
interface Place {
  path: string;
  trashed: boolean;
}

/**
 * A file of a note, read once, and what it is: as before the Apply (B), as after it (A), a restore
 * that stopped half way (P: at the path before, empty or the first bytes of the note), or other (O).
 */
interface Seen {
  file: Place;
  bytes: Buffer;
  is: "B" | "A" | "P" | "O";
}

/** What the undo did to one note. `open` is a state the undo cannot settle: the receipt stays for the next undo. */
type NoteOutcome = { done: "back" | "done" } | { kept: string } | { open: string };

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
  refuseGitBusy(store, `undo the Apply of ${scope}`);

  const byId = new Map<string, Place[]>();
  for (const file of [...store.notes(), ...store.notes({ trashed: true })]) byId.set(file.id, [...(byId.get(file.id) ?? []), file]);
  const undone: AuditUndone = { at: nowIso(), notes: [], kept: [] };
  const restored: string[] = [];
  const updated: string[] = [];
  let wrote = false;
  const write = (path: string, bytes: Buffer) => {
    writeAtomic(path, bytes);
    store.track(path);
    wrote = true;
  };
  const remove = (path: string) => {
    rmSync(path, { force: true });
    store.track(path);
    wrote = true;
  };
  const create = (path: string, bytes: Buffer) => {
    if (!writeNew(path, bytes)) return false;
    store.track(path);
    wrote = true;
    return true;
  };

  // Before a restore writes a byte, the receipt says so. A retry then knows that a short file at that path is its own.
  // Once the note's bytes are at the path, the mark goes, so a later cut of that file stays the user's edit.
  const claim = (id: string, path: string | undefined) => {
    const mark = ({ restoring: _, ...rest }: AppliedNote): AppliedNote => (path === undefined ? rest : { ...rest, restoring: path });
    audit.applied = { ...audit.applied!, notes: audit.applied!.notes.map((note) => (note.id === id ? mark(note) : note)) };
    writeAll(store, all);
  };

  const open: AppliedNote[] = [];
  for (const note of applied.notes) {
    const outcome = undoNote(store, note, byId.get(note.id) ?? [], { write, remove, create, claim });
    if (!("open" in outcome) && audit.applied!.notes.some((one) => one.id === note.id && one.restoring !== undefined)) claim(note.id, undefined);
    if ("done" in outcome) {
      undone.notes.push(note.id);
      if (outcome.done === "back") (inTrash(note.after) && !inTrash(note.before) ? restored : updated).push(note.id);
    } else if ("kept" in outcome) undone.kept.push({ id: note.id, why: outcome.kept });
    else {
      undone.kept.push({ id: note.id, why: outcome.open, open: true });
      // The undo ended normally, so no restore of it stopped half way: the mark goes.
      const { restoring: _, ...rest } = note;
      open.push(rest);
    }
  }

  // The rules that the Apply added to an instruction file. The store's git does not hold that file.
  const rules = applied.instructions;
  let rulesLeft = false;
  let rulesStayed: Splice[] = [];
  if (rules) {
    try {
      ({ report: undone.instructions, stayed: rulesStayed } = undoRules(store, applied, rules, open));
    } catch (error) {
      // The notes are done. Only the rules wait, for a file that kb can read and write again.
      undone.instructions = { file: rules.name, removed: 0, gone: 0, kept: 0, error: `cannot change ${shortPath(rules.path)}: ${(error as Error).message}` };
      rulesLeft = true;
    }
  }

  if (wrote) afterWrite(store, `kb: undo the apply of the audit of ${scope}\n\nkb-undo: ${applied.id}`);
  if (open.length > 0 || rulesLeft) {
    // The receipt stays, with only what is left, and a new Apply waits for it.
    const steps = [
      ...(open.length > 0 ? [`settle the files of ${open.map((note) => note.id).join(", ")} so each id has one file`] : []),
      ...(rulesLeft ? [`make ${shortPath(rules!.path)} the file that the Apply wrote, one that kb can read and write`] : []),
    ];
    undone.left = `${steps.join(", and ")}, then run kb audit undo again.`;
    const instructions = rulesLeft ? rules : rulesStayed.length > 0 ? { ...rules!, splices: rulesStayed } : undefined;
    audit.applied = { ...applied, notes: open, instructions, left: undone.left };
  } else {
    // Every note is as before the Apply now, or it changed since and stays. The receipt is used.
    audit.applied = used(applied, undone);
  }
  writeAll(store, all);
  logWrites(store, "restore", restored);
  logWrites(store, "update", updated);
  return { status: "undone", scope, applied: applied.at, undone };
}

/**
 * Put one note back. `files` are the files that have the note's id now. Each is read once and sorted
 * from that one read, and a write or a delete goes only to a file that still has the bytes it was sorted by.
 */
/**
 * The writes of an undo. `create` writes only a file that does not exist, and returns false when one
 * does. `claim` saves in the receipt that a restore to the path starts, or with no path that it is done.
 */
interface Writes {
  write: (path: string, bytes: Buffer) => void;
  remove: (path: string) => void;
  create: (path: string, bytes: Buffer) => boolean;
  claim: (id: string, path: string | undefined) => void;
}

function undoNote(store: Store, note: AppliedNote, found: Place[], { write, remove, create, claim }: Writes): NoteOutcome {
  const before = bytesOf(note.before), after = bytesOf(note.after);
  const moves = inTrash(note.before) !== inTrash(note.after);
  const to = join(store.home, note.before.path);
  /**
   * Empty, or the first bytes of the note before the Apply: what a restore that stopped half way leaves.
   * Only a restore that the receipt marks: without the mark, such a file is the user's, such as an edit.
   */
  const mine = note.restoring === note.before.path;
  const partial = (bytes: Buffer) => mine && bytes.length < before.length && before.subarray(0, bytes.length).equals(bytes);
  const read = (path: string) => {
    try {
      return readFileSync(path);
    } catch {
      return undefined;
    }
  };
  // Such a file may not parse as a note, so the store does not list it. It is at the path before, and it is this undo's own.
  const stub = moves && !found.some((file) => file.path === to) ? read(to) : undefined;
  const files = stub !== undefined && partial(stub) ? [...found, { path: to, trashed: inTrash(note.before) }] : found;
  if (files.length === 0) return { kept: "no file has this id now" };
  const seen: Seen[] = files.map((file) => {
    const bytes = readFileSync(file.path);
    const at = (state: NoteFile, want: Buffer) => file.trashed === inTrash(state) && bytes.equals(want);
    return { file, bytes, is: at(note.before, before) ? "B" : at(note.after, after) ? "A" : moves && file.path === to && partial(bytes) ? "P" : "O" };
  });
  /** The file has the bytes the undo sorted it by. A writer outside the lock may have changed it since. */
  const still = (one: Seen) => read(one.file.path)?.equals(one.bytes) === true;
  const moved = "changed while the undo ran";
  const where = (one: Seen) => one.file.path.slice(store.home.length + 1);
  const of = (is: Seen["is"]) => seen.filter((one) => one.is === is);
  const B = of("B"), A = of("A"), P = of("P"), O = of("O");

  // A restore that stopped half way: it is finished, then the copy in the trash goes, as in a whole restore.
  if (P.length === 1 && B.length === 0 && O.length === 0 && A.length <= 1) {
    const [stopped] = P as [Seen];
    if (!still(stopped)) return { open: `${where(stopped)} ${moved}` };
    write(stopped.file.path, before);
    claim(note.id, undefined);
    const [copy] = A;
    if (copy) {
      if (!still(copy)) return { open: `${where(copy)} changed while the undo ran, so it and ${note.before.path} both stay` };
      remove(copy.file.path);
    }
    return { done: "back" };
  }

  if (seen.length === 1) {
    const [one] = seen as [Seen];
    if (one.is === "B") return { done: "done" };
    if (one.is === "O") return { kept: "changed since the Apply" };
    // The note is as the Apply left it. In the same place, it is written where it is now, also when a rename gave it another name.
    if (inTrash(note.before) === inTrash(note.after)) {
      if (!still(one)) return { kept: moved };
      write(one.file.path, before);
      return { done: "back" };
    }
    // The Apply moved it. The file before goes back first, then the file after goes: a crash between the two leaves both, never neither.
    const to = join(store.home, note.before.path);
    // Another file is at the path. It is not this undo's, so neither goes, and the receipt waits.
    if (existsSync(to)) return { open: `${note.before.path} is taken by another file, so it and ${where(one)} both stay` };
    if (!still(one)) return { kept: moved };
    // A file may appear at the target after the check: the restore never writes over it.
    claim(note.id, note.before.path);
    if (!create(to, before)) return { open: `${note.before.path} appeared while the undo ran, so it and ${where(one)} both stay` };
    // Another writer may put its own file at the path after the create: then the note is only in the trash.
    if (read(to)?.equals(before) !== true) return { open: `${note.before.path} changed while the undo ran, so it and ${where(one)} both stay` };
    claim(note.id, undefined);
    // A writer may change the copy that goes while the restore runs: then both copies stay, for the next undo.
    if (!still(one)) return { open: `${where(one)} changed while the undo ran, so it and ${note.before.path} both stay` };
    remove(one.file.path);
    return { done: "back" };
  }

  if (seen.length === 2) {
    // A move that stopped half way left the file before and the file after. The file after goes.
    if (B.length === 1 && A.length === 1) {
      if (!still(A[0]!)) return { kept: moved };
      remove(A[0]!.file.path);
      return { done: "back" };
    }
    // A move that stopped half way, and a clone edited one copy before a sync merged both. The edited
    // copy is the note: the copy in the other place, which is a state of the receipt, goes.
    const extra = [...B, ...A][0];
    if (O.length === 1 && extra && extra.file.trashed !== O[0]!.file.trashed) {
      if (!still(extra)) return { kept: moved };
      remove(extra.file.path);
      return { kept: `changed since the Apply. Took out the other copy, ${where(extra)}` };
    }
  }
  return { open: `${seen.length} files have this id: ${seen.map(where).join(", ")}` };
}

/** Take the rules of the Apply out of the instruction file, except the rules that are not surely kb's. */
function undoRules(store: Store, applied: Applied, rules: NonNullable<Applied["instructions"]>, open: AppliedNote[]): { report: NonNullable<AuditUndone["instructions"]>; stayed: Splice[] } {
  // The receipt has the file at the end of every link. A link put at that path, or above it, since the Apply leads to another file: kb writes neither.
  const elsewhere = resolvesTo(rules.path);
  if (elsewhere !== rules.path) throw new KbError(`it leads to ${elsewhere === undefined ? "nothing" : shortPath(elsewhere)} now, not to the file that the Apply wrote`);
  const text = existsSync(rules.path) ? readFileSync(rules.path, "utf8") : "";
  // A pending Apply may have stopped before it wrote the file: a rule there now may be the user's.
  if (applied.pending && !rules.written) {
    const there = rules.splices.filter((splice) => hasRule(text, (splice.rule ?? splice.inserted).join("\n"))).length;
    return { report: { file: rules.name, removed: 0, gone: rules.splices.length - there, kept: 0, ...(there > 0 ? { unmarked: there } : {}) }, stayed: [] };
  }
  // A rule stays while a note it holds stays promoted: else no session gets that note or the rule.
  // A note in the trash counts too: a restore brings it back still marked as moved.
  const marked = [...store.notes(), ...store.notes({ trashed: true })].filter((note) => note.promoted_to);
  const promoted = new Set(marked.map((note) => note.id));
  // The receipt names only the notes of this Apply. Any note marked as moved to a file of this name
  // needs its rule too, from any scope and any Apply: a removal must leave each of its lines in the file.
  const needs: Need[] = marked.filter((note) => note.promoted_to === basename(rules.name) && note.promoted_rule).map((note) => ({ id: note.id, lines: note.promoted_rule! }));
  const holds = (splice: Splice) => (splice.notes ?? []).filter((id) => promoted.has(id));
  const held = rules.splices.filter((splice) => holds(splice).length > 0);
  const settled = held.filter((splice) => holds(splice).some((id) => !open.some((note) => note.id === id)));
  const { content, removed, gone, kept: moved, needed } = unsplice(text, rules.splices.filter((splice) => holds(splice).length === 0), settled, needs);
  // A file that the Apply created goes away when nothing else is in it.
  if (existsSync(rules.path) && rules.created && content === "") rmSync(rules.path, { force: true });
  else if (removed > 0) replaceFile(rules.path, content);
  const ruleOf = (splice: Splice) => (splice.rule ?? splice.inserted).map((line) => line.trim()).find(Boolean) ?? "";
  const kept = needed.map(({ splice }) => splice);
  const stayed = rules.splices.filter((splice) => held.includes(splice) || moved.includes(splice) || kept.includes(splice));
  // A rule next to a rule that only an open note holds is not moved: it waits for that note, and the
  // next undo takes it out. To tell, the undo takes the waiting rules out too, on a copy, as the next undo will.
  const unsettled = held.filter((splice) => !settled.includes(splice));
  const blocked = unsettled.length > 0 ? unsplice(content, rules.splices.filter((splice) => moved.includes(splice) || unsettled.includes(splice)), [...settled, ...kept]).kept.filter((splice) => moved.includes(splice)) : moved;
  const waiting = moved.length - blocked.length;
  const named = [...held.map((splice) => ({ rule: ruleOf(splice), notes: holds(splice) })), ...needed.map(({ splice, notes }) => ({ rule: ruleOf(splice), notes }))];
  return { report: { file: rules.name, removed, gone, kept: blocked.length, ...(waiting > 0 ? { waiting } : {}), ...(named.length > 0 ? { held: named } : {}) }, stayed };
}

/** The file that a path leads to through every link: the path itself when nothing is there, undefined for a link to nothing. */
function resolvesTo(path: string): string | undefined {
  try {
    lstatSync(path);
  } catch {
    // Nothing at the path. A link in a folder above it still counts.
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** The lines `kb audit undo` prints, and the page's message after an undo. */
export function undoText(outcome: UndoOutcome): string {
  if (outcome.status === "nothing") return outcome.reason;
  const { undone, scope } = outcome;
  const back = undone.notes.length;
  const lines = [`${undone.left ? "undid part of" : "undid"} the Apply of the audit of ${scope} from ${outcome.applied}: ${back === 1 ? "1 note is as it was" : `${back} notes are as they were`}`];
  if (undone.kept.length > 0) {
    lines.push(`kept ${undone.kept.length === 1 ? "1 note" : `${undone.kept.length} notes`} as ${undone.kept.length === 1 ? "it is" : "they are"}, since ${undone.kept.length === 1 ? "it" : "they"} changed after the Apply:`);
    for (const { id, why } of undone.kept) lines.push(`  ${id}: ${why}`);
  }
  if (undone.instructions) lines.push(...rulesText(undone.instructions));
  if (undone.left) lines.push(`not finished: ${undone.left}`);
  return lines.join("\n");
}

/** What the undo did to the rules, for the terminal and the page. */
export function rulesText(rules: NonNullable<AuditUndone["instructions"]>): string[] {
  const { file, removed, gone, kept, held, unmarked, waiting, error } = rules;
  if (error) return [`${file}: ${error}. Its rules wait for the next undo.`];
  const parts = [`took out ${removed} ${removed === 1 ? "rule" : "rules"} that the Apply added`];
  if (gone > 0) parts.push(`${gone} ${gone === 1 ? "was" : "were"} not in the file any more`);
  if (kept > 0) parts.push(`left ${kept} that moved or that the file has twice. Check the file.`);
  const lines = [`${file}: ${parts.join(", ")}`];
  if (waiting) lines.push(`${file}: left ${waiting} ${waiting === 1 ? "rule" : "rules"} next to a rule that waits for a note with more than one file. The next undo takes ${waiting === 1 ? "it" : "them"} out.`);
  if (unmarked) lines.push(`${file}: left ${unmarked} ${unmarked === 1 ? "rule" : "rules"}, since the Apply stopped before it marked them as written. Check them by hand.`);
  for (const { rule, notes } of held ?? []) lines.push(`${file}: left the rule "${rule}", since ${notes.join(", ")} ${notes.length === 1 ? "is" : "are"} still marked as moved to it`);
  return lines;
}
