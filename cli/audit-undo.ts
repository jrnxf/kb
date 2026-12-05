// `kb audit undo`: take back an Apply, the last one of a scope or the one with an id. Each Apply kept
// a receipt: for each note it changed, the file before and after, with its place (notes/ or trash/).
// The undo does not look in the store's history for the Apply, because a sync can squash or rewrite that commit.
//
// The undo converges, one note at a time. It reads each file of a note once and sorts it: as the
// Apply found it, as the Apply left it, or other. A note as the Apply left it goes back. A note as
// it was before the Apply is done. A note in any other state changed since the Apply: the undo
// leaves it and names it. Before a write or a delete, the undo reads the file again, and leaves a
// file whose bytes are not the bytes it sorted. So a crash at any point leaves each file before or
// after, and the next undo finishes the job. A sync may commit half an undo in between. That is
// fine too. The undo finds each note by its id, in every scope and in the trash, so a renamed file
// is found.

import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { type Applied, type AppliedNote, type Audit, type NoteFile, StaleApplyError, bytesOf, findReceipt, laterApplies, lastReceipt, readAll, refuseGitBusy, underLock, waitStep, whatIsLeft, writeAll } from "./audit.ts";
import { type Need, type Splice, hasRule, replaceFile, shortPath, unsplice } from "./instructions.ts";
import { repoRoot } from "./repos.ts";
import { KbError } from "./note.ts";
import { type NewFile, type Store, type StoredNote, gitWithin, tilde, writeAtomic, writeNew } from "./store.ts";
import type { AuditUndone, UndoOutcome } from "./wire.ts";
import { afterWrite, logWrites, nowIso } from "./write.ts";

export { StaleApplyError };

/** The receipt once it is used: it keeps no note text, so the notes of the Apply do not stay in the audits file. */
const used = (applied: Applied, undone: AuditUndone): Applied => ({ id: applied.id, at: applied.at, ...(applied.seq ? { seq: applied.seq } : {}), ...(applied.auto ? { auto: true as const } : {}), notes: [], undone });

const inTrash = (state: NoteFile) => state.path.startsWith(`trash${sep}`);

/** A note file: its path, and whether it is in the trash. */
interface Place {
  path: string;
  trashed: boolean;
}

/** A file of a note, read once, and what it is: as before the Apply (B), as after it (A), or other (O). */
interface Seen {
  file: Place;
  bytes: Buffer;
  is: "B" | "A" | "O";
}

/**
 * What the undo did to one note. `open` is a state the undo cannot settle: the receipt stays for the
 * next undo. `step` is what the user does first, when it is more than to settle the files of the id.
 */
type NoteOutcome = { done: "back" | "done" } | { kept: string } | { open: string; step?: string };

/**
 * Take back an Apply. With only a scope, the last Apply of that scope. With an id, that Apply: in
 * the scope when one is given (the page), or in any scope (`kb audit undo <id>`, from any folder).
 */
export function undoAudit(store: Store, scope: string | null, applyId?: string): UndoOutcome {
  return underLock(store, `undo the Apply ${applyId ?? `of ${scope}`}`, () => undoLocked(store, scope, applyId));
}

function undoLocked(store: Store, given: string | null, applyId?: string): UndoOutcome {
  const all = readAll(store);
  let audit: Audit | undefined;
  let applied: Applied | undefined;
  if (applyId === undefined) {
    audit = given === null ? undefined : all[given];
    applied = lastReceipt(audit);
  } else {
    ({ audit, applied } = findReceipt(all, applyId) ?? {});
    if (given !== null && audit?.scope !== given) throw new StaleApplyError(`kb no longer keeps the Apply that this page shows for ${given}. Reload the page.`);
  }
  const scope = audit?.scope ?? given ?? "global";
  const nothing = (reason: string): UndoOutcome => ({ status: "nothing", scope, reason });
  if (!audit || !applied) return nothing(applyId === undefined ? `nothing to undo for ${scope}: kb has no Apply of its audit to take back` : `nothing to undo: kb keeps no Apply ${applyId}. A receipt lives ${store.config().trashDays} days.`);
  if (applied.undone) return nothing(`nothing to undo for ${scope}: ${applyId === undefined ? "the last Apply" : `the Apply ${applyId}`} was taken back at ${applied.undone.at}`);
  refuseGitBusy(store, `undo the Apply of ${scope}`);
  const receipts = audit.receipts!;
  const place = receipts.indexOf(applied);
  // A newer Apply that is not taken back may have written a note of this one again, even to the bytes this one left, also
  // after a move to another scope. Its undo goes first: else this undo writes over it, and it cannot be taken back. Only those notes wait.
  const blocking = laterApplies(all, audit, applied);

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
    const made = writeNew(path, bytes);
    if (made === "written") {
      store.track(path);
      wrote = true;
    }
    return made;
  };

  const open: AppliedNote[] = [];
  const steps = new Map<string, string>();
  for (const note of applied.notes) {
    const first = blocking([note.id])[0]?.id;
    // A note that a newer Apply changed too waits for its undo, also when it looks as before this Apply: the newer
    // Apply may have written these bytes back, and its undo then brings back the bytes that this one must take back.
    const outcome: NoteOutcome =
      first !== undefined ? { open: `the newer Apply ${first} changed it too`, step: waitStep(first) } : undoNote(store, note, byId.get(note.id) ?? [], { write, remove, create });
    if (!("open" in outcome)) rmSync(noLinkCopy(store, note.id), { force: true });
    if ("done" in outcome) {
      undone.notes.push(note.id);
      if (outcome.done === "back") (inTrash(note.after) && !inTrash(note.before) ? restored : updated).push(note.id);
    } else if ("kept" in outcome) undone.kept.push({ id: note.id, why: outcome.kept });
    else {
      undone.kept.push({ id: note.id, why: outcome.open, open: true });
      open.push(note);
      if (outcome.step) steps.set(note.id, outcome.step);
    }
  }

  // The rules that the Apply added to an instruction file. The store's git does not hold that file.
  const rules = applied.instructions;
  let rulesLeft = false;
  let rulesStayed: Splice[] = [];
  // A receipt that only names the file of a rule the user wrote has nothing to take out.
  if (rules && rules.splices.length > 0) {
    try {
      ({ report: undone.instructions, stayed: rulesStayed } = undoRules(store, audit.root, applied, rules, open));
    } catch (error) {
      // The notes are done. Only the rules wait, for a file that kb can read and write again.
      undone.instructions = { file: rules.name, removed: 0, gone: 0, kept: 0, error: `cannot change ${shortPath(rules.path)}: ${(error as Error).message}` };
      rulesLeft = true;
    }
  }

  if (wrote) afterWrite(store, `kb: undo the apply of the audit of ${scope}\n\nkb-undo: ${applied.id}`);
  if (open.length > 0 || rulesLeft) {
    // The receipt stays, with only what is left, and a new Apply waits for it.
    const settle = open.filter((note) => !steps.has(note.id));
    // Every newer Apply that still blocks a note waits, newest first: a finished undo takes only its own step out.
    const waiting = open.filter((note) => blocking([note.id]).length > 0).map((note) => note.id);
    const left = [
      ...blocking(waiting).map((other) => waitStep(other.id)),
      ...new Set(open.filter((note) => steps.has(note.id) && !waiting.includes(note.id)).map((note) => steps.get(note.id)!)),
      ...(settle.length > 0 ? [`settle the files of ${settle.map((note) => note.id).join(", ")} so each id has one file`] : []),
      ...(rulesLeft ? [`make ${shortPath(rules!.path)} the file that the Apply wrote, one that kb can read and write`] : []),
    ];
    const instructions = rulesLeft ? rules : rulesStayed.length > 0 ? { ...rules!, splices: rulesStayed } : undefined;
    receipts[place] = { ...applied, notes: open, instructions, ...whatIsLeft(applied.id, left) };
    undone.left = receipts[place].left;
  } else {
    // Every note is as before the Apply now, or it changed since and stays. The receipt is used.
    receipts[place] = used(applied, undone);
    // An older undo that waited for this one no longer does: its steps, its text and its next command lose this undo together.
    const finished = waitStep(applied.id);
    for (const each of Object.values(all)) {
      each.receipts?.forEach((other, i) => {
        if (!other.steps?.includes(finished)) return;
        each.receipts![i] = { ...other, ...whatIsLeft(other.id, other.steps.filter((step) => step !== finished)) };
      });
    }
  }
  writeAll(store, all);
  logWrites(store, "restore", restored);
  logWrites(store, "update", updated);
  return { status: "undone", scope, applied: applied.at, undone };
}

/** Where an undo on a file system with no hard links puts a note as before the Apply, for the user to move to its path. */
const noLinkCopy = (store: Store, id: string) => store.statePath(`undo-${id}.md`);

/** The writes of an undo. `create` writes the whole file in one step, only where no file is. */
interface Writes {
  write: (path: string, bytes: Buffer) => void;
  remove: (path: string) => void;
  create: (path: string, bytes: Buffer) => NewFile;
}

/**
 * Put one note back. `found` are the files that have the note's id now. Each is read once and sorted
 * from that one read, and a write or a delete goes only to a file that still has the bytes it was sorted by.
 */
function undoNote(store: Store, note: AppliedNote, found: Place[], { write, remove, create }: Writes): NoteOutcome {
  const before = bytesOf(note.before), after = bytesOf(note.after);
  const read = (path: string) => {
    try {
      return readFileSync(path);
    } catch {
      return undefined;
    }
  };
  if (found.length === 0) return { kept: "no file has this id now" };
  const seen: Seen[] = found.map((file) => {
    const bytes = readFileSync(file.path);
    const at = (state: NoteFile, want: Buffer) => file.trashed === inTrash(state) && bytes.equals(want);
    return { file, bytes, is: at(note.before, before) ? "B" : at(note.after, after) ? "A" : "O" };
  });
  /** The file has the bytes the undo sorted it by. A writer outside the lock may have changed it since. */
  const still = (one: Seen) => read(one.file.path)?.equals(one.bytes) === true;
  const moved = "changed while the undo ran";
  const where = (one: Seen) => one.file.path.slice(store.home.length + 1);
  const of = (is: Seen["is"]) => seen.filter((one) => one.is === is);
  const B = of("B"), A = of("A"), O = of("O");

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
    const taken = { step: `move ${shortPath(to)} out of the way, since it takes the path of ${note.id}` };
    if (existsSync(to)) return { open: `${note.before.path} is taken by another file, so it and ${where(one)} both stay`, ...taken };
    if (!still(one)) return { kept: moved };
    // A file may appear at the target after the check: the restore never writes over it.
    const made = create(to, before);
    if (made === "taken") return { open: `${note.before.path} appeared while the undo ran, so it and ${where(one)} both stay`, ...taken };
    if (made === "no-links") {
      // The file has the exact bytes of the receipt, so the next undo sees the note as before the Apply: the trash copy has a
      // trash date, and kb restore writes the note again. A move in the store's own file system puts the whole file there in one step.
      const copy = noLinkCopy(store, note.id);
      writeAtomic(copy, before);
      return { open: `this file system has no hard links, so ${where(one)} stays in the trash`, step: `put ${note.id} back with mv -n ${quote(copy)} ${quote(to)}` };
    }
    // Another writer may replace the restored file before the trash copy goes: then the trash copy is the only copy of the note.
    if (read(to)?.equals(before) !== true) return { open: `${note.before.path} changed while the undo ran, so it and ${where(one)} both stay` };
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
      store.track(B[0]!.file.path);
      return { done: "back" };
    }
    // A move that stopped half way, and a clone edited one copy before a sync merged both. The edited
    // copy is likely the note, but the undo deletes no copy it cannot prove is extra: the user picks.
    const extra = [...B, ...A][0];
    if (O.length === 1 && extra && extra.file.trashed !== O[0]!.file.trashed) {
      return { open: `${where(O[0]!)} changed since the Apply, and ${where(extra)} is a copy from the Apply. To keep the changed note, delete ${where(extra)}` };
    }
  }
  return { open: `${seen.length} files have this id: ${seen.map(where).join(", ")}` };
}

/** A path as one shell word. */
const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

/** Take the rules of the Apply out of the instruction file, except the rules that are not surely kb's. */
function undoRules(store: Store, root: string | null, applied: Applied, rules: NonNullable<Applied["instructions"]>, open: AppliedNote[]): { report: NonNullable<AuditUndone["instructions"]>; stayed: Splice[] } {
  // The receipt has the file at the end of every link. A link put at that path, or above it, since the Apply leads to another file: kb writes neither.
  const elsewhere = resolvesTo(rules.path);
  if (elsewhere !== rules.path) throw new KbError(`it leads to ${elsewhere === undefined ? "nothing" : shortPath(elsewhere)} now, not to the file that the Apply wrote`);
  const text = existsSync(rules.path) ? readFileSync(rules.path, "utf8") : "";
  // A pending Apply may have stopped before it wrote the file: a rule there now may be the user's. A carried
  // rule is kb's all the same: an earlier Apply wrote it.
  if (applied.pending && !rules.written) {
    const fresh = rules.splices.filter((splice) => !splice.carried);
    const there = fresh.filter((splice) => hasRule(text, (splice.rule ?? splice.inserted).join("\n"))).length;
    const unmarked = { gone: fresh.length - there, ...(there > 0 ? { unmarked: there } : {}) };
    if (fresh.length === rules.splices.length) return { report: { file: rules.name, removed: 0, kept: 0, ...unmarked }, stayed: [] };
    const carried = undoRules(store, root, { ...applied, pending: undefined }, { ...rules, splices: rules.splices.filter((splice) => splice.carried) }, open);
    return { report: { ...carried.report, gone: carried.report.gone + unmarked.gone, ...(there > 0 ? { unmarked: there } : {}) }, stayed: carried.stayed };
  }
  // A rule stays while a note it holds stays promoted: else no session gets that note or the rule.
  // A note in the trash counts too: a restore brings it back still marked as moved.
  const marked = [...store.notes(), ...store.notes({ trashed: true })].filter((note) => note.promoted_to);
  const promoted = new Set(marked.map((note) => note.id));
  // The receipt names only the notes of this Apply. Any note marked as moved to this file needs its rule
  // too, from any scope and any Apply: a removal must leave each of its lines in the file. The receipts
  // of this machine say to which file a note's rule went. A note that none names (an Apply that is
  // gone, or another machine's) counts for every file of its name: the name of this Apply, of the file
  // at the end of its link, or of any other link to that file. A link and the file it leads to are one file.
  const files = new Map<string, Set<string>>();
  for (const audit of Object.values(readAll(store))) {
    for (const each of audit.receipts ?? []) {
      if (each.undone || !each.instructions) continue;
      const ids = [...each.instructions.splices.flatMap((splice) => splice.notes ?? []), ...(each.instructions.reused ?? [])];
      for (const id of ids) files.set(id, (files.get(id) ?? new Set()).add(each.instructions.path));
    }
  }
  // The name of a note is looked up in each folder that can hold an instruction file: next to this file, at the global
  // file, in the checkout of the audit, in the checkout of each marked note, and in the linked worktrees of each. A newer
  // audit or the record of a repo may name another checkout than the one of a move. The name counts when it is this
  // file there: through a link, or in another case on a file system that ignores case.
  const checkouts = new Set([dirname(rules.path), root, ...marked.map((note) => repoRoot(store, note.scope))]);
  const roots = [...checkouts].flatMap((checkout) => (checkout ? worktreesOf(checkout) : []));
  const folders = [...new Set([dirname(rules.path), dirname(tilde(store.config().globalInstructions)), ...roots.flatMap((root) => [root, join(root, ".claude")])])];
  const names = [basename(rules.name), basename(rules.path)];
  // Read before any write. Many notes name the same file, so each name is looked up once.
  const target = fileIdentity(rules.path);
  const looked = new Map<string, boolean>();
  const isThisFile = (name: string) => {
    let is = looked.get(name);
    if (is === undefined) looked.set(name, (is = names.includes(name) || (target !== undefined && folders.some((folder) => fileIdentity(join(folder, name)) === target))));
    return is;
  };
  const here = (note: StoredNote) => files.get(note.id)?.has(rules.path) ?? isThisFile(note.promoted_to!);
  const needs: Need[] = marked.filter((note) => note.promoted_rule && here(note)).map((note) => ({ id: note.id, lines: note.promoted_rule! }));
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

/** The same for two paths that are one file, through every link. Undefined for a path with no file. */
function fileIdentity(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/** `root` and, when it is in a git repo, the main checkout and every linked worktree of that repo. */
function worktreesOf(root: string): string[] {
  // With -z each entry ends with a NUL, so a path with a newline is whole. The undo holds the store
  // lock, so a git that hangs, as on a dead mount, gets 5 seconds and then only `root` counts.
  const listed = gitWithin(root, 5000, "worktree", "list", "--porcelain", "-z");
  const lines = listed.ok ? listed.out.split("\0") : [];
  return [root, ...lines.filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length))];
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
