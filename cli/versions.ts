// The receipt of a change that kb made to a note by itself, so one command takes the change back.
// Before `kb add --auto` writes an update, it saves the exact bytes of the file before and the
// exact bytes it will write, under a random operation id. `kb revert <id> <op>` compares the file
// with them. The receipts are per machine, in .state/versions/, and age out with the trash.

import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { KbError } from "./note.ts";
import type { Store } from "./store.ts";
import { writeAtomic } from "./store.ts";

const VERSIONS = "versions";
const OP = /^[0-9a-f]{16}$/;

/** A receipt: the file as it was, the file as kb wrote it, and when. */
interface Receipt {
  before: string;
  after: string;
  at: string;
}

const pathOf = (store: Store, id: string, op: string) => store.statePath(join(VERSIONS, id, `${op}.json`));

/**
 * Save the receipt of a change before kb writes it. Returns the operation id, which `kb revert`
 * takes. The id is random, so two changes never share one. When the receipt cannot be saved,
 * this throws, and the caller writes nothing.
 */
export function saveReceipt(store: Store, id: string, before: string, after: string, now = new Date()): string {
  const op = randomBytes(8).toString("hex");
  try {
    writeAtomic(pathOf(store, id, op), JSON.stringify({ before, after, at: now.toISOString() } satisfies Receipt));
  } catch (error) {
    throw new KbError(`kb could not save the undo of the change to ${id}, so it changed nothing: ${error instanceof Error ? error.message : String(error)}`);
  }
  return op;
}

/**
 * Take back the change of `op` by the bytes of its receipt. The caller holds the git lock.
 * - The file holds the bytes that kb wrote: the bytes before go back, exactly.
 * - The file holds the bytes before: the change is taken back already, and nothing is written.
 * - Anything else: a later change is in the file, and a revert would lose it. Refused.
 * The receipt stays, so a second run says "done" and cannot hit a later change.
 */
export function revertReceipt(store: Store, id: string, op: string): { path: string; done: boolean } {
  if (!OP.test(op)) throw new KbError(`no change ${op} of ${id}. \`kb status\` prints the undo of each change that kb made by itself.`);
  let receipt: Receipt;
  try {
    receipt = JSON.parse(readFileSync(pathOf(store, id, op), "utf8")) as Receipt;
  } catch {
    throw new KbError(`no change ${op} of ${id} on this machine. It aged out with the trash, or kb made it on another machine.`);
  }
  const note = store.find(id);
  if (!note || note.trashed) throw new KbError(`${id} is not an active note. Restore it first, with kb restore ${id}.`);
  let now: string;
  try {
    now = readFileSync(note.path, "utf8");
  } catch {
    throw new KbError(`kb could not read ${id}. Nothing was written.`);
  }
  if (now === receipt.before) return { path: note.path, done: true };
  if (now !== receipt.after) {
    throw new KbError(`${id} changed after kb wrote it, so a revert would lose that change. Nothing was written. \`kb show ${id}\` prints the note now. The text before kb's change is in ${pathOf(store, id, op)}.`);
  }
  writeAtomic(note.path, receipt.before);
  store.track(note.path);
  return { path: note.path, done: false };
}

/** Remove the receipts older than `days`, by the time of the file. */
export function pruneVersions(store: Store, days: number, now = Date.now()): void {
  const root = store.statePath(VERSIONS);
  const oldest = now - days * 86_400_000;
  if (!Number.isFinite(oldest)) return; // a number of days that no date can hold: nothing is old enough
  let ids: string[];
  try {
    ids = readdirSync(root);
  } catch {
    return; // kb never kept a receipt on this machine
  }
  for (const id of ids) {
    const dir = join(root, id);
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        if (statSync(join(dir, name)).mtimeMs < oldest) rmSync(join(dir, name), { force: true });
      } catch {
        // gone already
      }
    }
    try {
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    } catch {
      // gone already
    }
  }
}
