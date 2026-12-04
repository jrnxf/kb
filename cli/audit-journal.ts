// The journal of an Apply or an undo. Both change several files and then make one commit. A process
// that stops between two of those steps would leave files that git does not hold, or a commit that
// the receipt does not know. So the command writes the journal first: every file that it will change,
// with the text before and after, and the line that its commit message will carry. Then it writes
// the files, commits, and clears the journal.
//
// The next Apply or undo reads a journal that is left over. When the commit exists in the history,
// the command finishes the work that came after it. Otherwise it puts every file back, as far as
// the file still holds the text that the command wrote.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { KbError } from "./note.ts";
import { type Store, writeAtomic } from "./store.ts";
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

export function readJournal<F>(store: Store): Journal<F> | null {
  try {
    return JSON.parse(readFileSync(journalPath(store), "utf8")) as Journal<F>;
  } catch {
    return null;
  }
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

/**
 * Put every file of the journal back to its text before, in the reverse order of the writes. A file
 * that holds neither the text after nor is gone as planned is left alone: the user changed it since.
 */
export function rollBack(store: Store, journal: Journal): void {
  const files = [
    ...(journal.instruction ? [{ ...journal.instruction, inStore: false }] : []),
    ...journal.files.map((file) => ({ ...file, path: join(store.home, file.path), inStore: true })),
  ].reverse();
  for (const file of files) if (textOf(file.path) === file.after) put(store, file.path, file.before, file.inStore);
}

/**
 * Write the files of the journal, commit them, and return what the commit did. A file that no longer
 * holds the text that the plan read stops the command before any write. The journal is on
 * disk before the first file changes. When a step fails, every file goes back, the journal goes, and
 * the error says why. After a commit the caller sets its own state and clears the journal.
 */
export function perform(store: Store, journal: Journal, message: string): { committed: boolean } {
  const read = [
    ...(journal.instruction ? [journal.instruction] : []),
    ...journal.files.map((file) => ({ ...file, path: join(store.home, file.path) })),
  ];
  const changed = read.filter((file) => textOf(file.path) !== file.before).map((file) => file.path.startsWith(`${store.home}/`) ? file.path.slice(store.home.length + 1) : file.path);
  if (changed.length > 0) throw new KbError(`a note changed while the command ran (${[...new Set(changed)].join(", ")}). Try again.`);
  saveJournal(store, journal);
  try {
    if (journal.instruction) put(store, journal.instruction.path, journal.instruction.after, false);
    for (const file of journal.files) put(store, join(store.home, file.path), file.after, true);
    saveJournal(store, { ...journal, phase: "written" });
    store.writeIndex();
    const made = store.commitPaths(message, journal.files.map((file) => file.path));
    if (made.error !== undefined) throw new KbError(`git refused the commit.\n${made.error}`);
    return { committed: made.committed };
  } catch (error) {
    rollBack(store, journal);
    clearJournal(store);
    store.writeIndex();
    throw error;
  }
}

/**
 * Settle a journal that a stopped process left. `finish` sets the state that comes after the
 * commit, and runs only when the commit exists.
 */
export function recover<F>(store: Store, finish: (final: F) => void): void {
  const journal = readJournal<F>(store);
  if (!journal) return;
  const commits = store.isGitRepo() && store.config().autocommit;
  const committed = commits ? store.hasCommit(journal.trailer) : journal.phase === "written";
  if (committed) {
    store.syncIndex(journal.files.map((file) => file.path));
    finish(journal.final);
  } else {
    rollBack(store, journal);
  }
  clearJournal(store);
  store.writeIndex();
}
