// The journal of an Apply or an undo. Both change several files and then make one commit. A process
// that stops between two of those steps would leave files that git does not hold, or a commit that
// the receipt does not know. So the command writes the journal first: every file that it will change,
// with the text before and after, and the line that its commit message will carry. Then it writes
// the files, commits, sets the real index, and clears the journal.
//
// Every command that writes the store takes the store's lock, and settles a journal that is left over
// as its first step. When the commit exists in the history, the command finishes the work that came
// after it. Otherwise it puts every file back, as one unit. A file that holds neither its text before
// nor its text after was changed since. Then nothing is written, the journal stays, and the error
// names the files.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { KbError } from "./note.ts";
import { type Store, git, writeAtomic } from "./store.ts";
import { pruneEmpty } from "./write.ts";

/** One file of the plan. `path` is relative to the store. `null` means no file. */
export interface JournalFile {
  path: string;
  before: string | null;
  after: string | null;
}

export interface Journal<F = unknown> {
  /** The line in the commit message. A journal whose line is in the history has its commit. */
  trailer: string;
  /** "planned" until every file is written. A store that does not commit has its commit at "written". */
  phase: "planned" | "written";
  files: JournalFile[];
  /** A file outside the store, with its absolute path. Git does not hold it. */
  instruction?: { path: string; before: string | null; after: string | null };
  /** What the command sets in its own state once the commit exists. */
  final: F;
}

const journalPath = (store: Store) => store.statePath("audit-journal.json");

/** An error that leaves the journal in place: the command wrote nothing more, and a later command settles the journal. */
export class JournalKept extends KbError {}

export function readJournal<F>(store: Store): Journal<F> | null {
  const path = journalPath(store);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Journal<F>;
  } catch {
    throw new JournalKept("an earlier kb command left a journal that kb cannot read (.state/audit-journal.json). Nothing was written. Check the files of that command, then delete the journal.");
  }
}

const OPERATIONS = ["MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply"];

/** The git operation that waits for the user in the store (a merge, a rebase, a revert, a cherry-pick), or undefined. */
export function gitBusy(store: Store): string | undefined {
  if (!store.isGitRepo()) return undefined;
  return OPERATIONS.find((name) => {
    const path = git(store.home, "rev-parse", "--git-path", name).out;
    return path !== "" && existsSync(resolve(store.home, path));
  });
}

/** Stop before a write while git has an operation in progress: its files and index are not the command's to change. */
export function checkNotBusy(store: Store): void {
  const busy = gitBusy(store);
  if (busy) throw new KbError(`git has an operation in progress in the store (${busy}). Finish or abort it, then run the command again.`);
}

const saveJournal = (store: Store, journal: Journal) => writeAtomic(journalPath(store), `${JSON.stringify(journal)}\n`);

export const clearJournal = (store: Store) => rmSync(journalPath(store), { force: true });

const textOf = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);

/** Make the file hold `text`, or remove it. A folder that the removal empties goes too. */
function put(store: Store, path: string, text: string | null, inStore: boolean): void {
  if (text === null) {
    rmSync(path, { force: true });
    if (inStore) pruneEmpty(dirname(path), join(store.home, path.slice(store.home.length + 1).split("/")[0]!));
  } else if (inStore) {
    writeAtomic(path, text);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

/** Every file of the journal, instruction file last. `shown` is the name in a message. */
function entries(store: Store, journal: Journal) {
  return [
    ...journal.files.map((file) => ({ ...file, shown: file.path, path: join(store.home, file.path), inStore: true })),
    ...(journal.instruction ? [{ ...journal.instruction, shown: journal.instruction.path, inStore: false }] : []),
  ];
}

/**
 * Put every file of the journal back to its text before, as one unit, in the reverse order of the
 * writes. A file that holds neither its text before nor its text after was changed since. Then
 * nothing is written, and the error names those files.
 */
export function rollBack(store: Store, journal: Journal): void {
  const all = entries(store, journal);
  const changed = all.filter((file) => {
    const now = textOf(file.path);
    return now !== file.before && now !== file.after;
  });
  if (changed.length > 0) {
    throw new JournalKept(`an earlier kb command stopped before its commit, and ${changed.map((file) => file.shown).join(", ")} changed after it. kb wrote nothing and keeps the journal (.state/audit-journal.json). Put ${changed.length === 1 ? "that file" : "those files"} in the state you want by hand, then delete the journal.`);
  }
  for (const file of all.reverse()) if (textOf(file.path) === file.after && file.after !== file.before) put(store, file.path, file.before, file.inStore);
}

/**
 * Write the files of the journal, commit them, and return what the commit did. A file that no longer
 * holds the text that the plan read stops the command before any write. The journal is on
 * disk before the first file changes. When a step fails, every file goes back, the journal goes, and
 * the error says why. After a commit the caller sets its own state and clears the journal.
 */
export function perform(store: Store, journal: Journal, message: string): { committed: boolean } {
  checkNotBusy(store);
  const changed = entries(store, journal).filter((file) => textOf(file.path) !== file.before).map((file) => file.shown);
  if (changed.length > 0) throw new KbError(`a note changed while the command ran (${[...new Set(changed)].join(", ")}). Try again.`);
  saveJournal(store, journal);
  let committed: boolean;
  try {
    if (journal.instruction) put(store, journal.instruction.path, journal.instruction.after, false);
    for (const file of journal.files) put(store, join(store.home, file.path), file.after, true);
    saveJournal(store, { ...journal, phase: "written" });
    store.writeIndex();
    const made = store.commitPaths(message, journal.files.map((file) => file.path));
    if (made.error !== undefined) throw new KbError(`git refused the commit.\n${made.error}`);
    committed = made.committed;
  } catch (error) {
    try {
      rollBack(store, journal);
    } catch (refused) {
      throw new JournalKept(`${(error as Error).message}\n${(refused as Error).message}`);
    }
    clearJournal(store);
    store.writeIndex();
    throw error;
  }
  // The commit exists. The journal stays until the real index holds what the commit holds for these paths.
  if (committed) {
    const failed = store.syncIndex(journal.files.map((file) => file.path));
    if (failed) throw new JournalKept(`the commit is made, but git could not set the index for its files (${failed}). kb keeps the journal, and the next kb command that writes finishes the work.`);
  }
  return { committed };
}

/**
 * Settle a journal that a stopped process left. `finish` sets the state that comes after the
 * commit, and runs only when the commit exists.
 */
export function recover<F>(store: Store, finish: (final: F) => void): void {
  const journal = readJournal<F>(store);
  if (!journal) return;
  checkNotBusy(store);
  const commits = store.isGitRepo() && store.config().autocommit;
  const committed = commits ? store.hasCommit(journal.trailer) : journal.phase === "written";
  if (committed) {
    const failed = store.syncIndex(journal.files.map((file) => file.path));
    if (failed) throw new JournalKept(`an earlier kb command made its commit, but git could not set the index for its files (${failed}). kb wrote nothing and keeps the journal (.state/audit-journal.json). Fix the cause, then run the command again.`);
    finish(journal.final);
  } else {
    rollBack(store, journal);
  }
  clearJournal(store);
  store.writeIndex();
}
