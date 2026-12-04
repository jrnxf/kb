// The receipt of a change that kb made to a note by itself, so one command takes the change back.
// Before `kb add --auto` writes an update, it saves the exact bytes of the file before and the
// exact bytes it will write, under a random operation id. `kb revert <id> <op>` compares the bytes
// of the file with them, never decoded text: two different files can decode to one text. The
// receipts are per machine, in .state/versions/, and age out with the trash.

import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { KbError } from "./note.ts";
import type { Store } from "./store.ts";
import { writeAtomic } from "./store.ts";

const VERSIONS = "versions";
const OP = /^[0-9a-f]{16}$/;

/** A receipt: the bytes of the file as it was and as kb wrote it, in base64, and when. */
interface Receipt {
  before: string;
  after: string;
  at: string;
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

const pathOf = (store: Store, id: string, op: string) => store.statePath(join(VERSIONS, id, `${op}.json`));

/**
 * Save the receipt of a change before kb writes it. Returns the operation id, which `kb revert`
 * takes. The id is random, so two changes never share one. When the receipt cannot be saved,
 * this throws, and the caller writes nothing.
 */
export function saveReceipt(store: Store, id: string, before: Buffer, after: Buffer, now = new Date()): string {
  const op = randomBytes(8).toString("hex");
  const path = pathOf(store, id, op);
  const text = JSON.stringify({ before: before.toString("base64"), after: after.toString("base64"), at: now.toISOString() } satisfies Receipt);
  try {
    try {
      writeAtomic(path, text);
    } catch (error) {
      // A prune removed the empty folder of the note after writeAtomic made it: make it again, once.
      if (errno(error) !== "ENOENT") throw error;
      writeAtomic(path, text);
    }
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
  let before: Buffer;
  let after: Buffer;
  try {
    const receipt = JSON.parse(readFileSync(pathOf(store, id, op), "utf8")) as Receipt;
    before = Buffer.from(receipt.before, "base64");
    after = Buffer.from(receipt.after, "base64");
  } catch {
    throw new KbError(`no change ${op} of ${id} on this machine. It aged out with the trash, or kb made it on another machine.`);
  }
  const note = store.find(id);
  if (!note || note.trashed) throw new KbError(`${id} is not an active note. Restore it first, with kb restore ${id}.`);
  let now: Buffer;
  try {
    now = readFileSync(note.path);
  } catch {
    throw new KbError(`kb could not read ${id}. Nothing was written.`);
  }
  if (now.equals(before)) return { path: note.path, done: true };
  if (!now.equals(after)) {
    throw new KbError(`${id} changed after kb wrote it, so a revert would lose that change. Nothing was written. \`kb show ${id}\` prints the note now. The text before kb's change is in ${pathOf(store, id, op)}.`);
  }
  writeAtomic(note.path, before);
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
      removeIfEmpty(dir);
    } catch {
      // not a folder, or no access: the next prune tries again
    }
  }
}

/**
 * Remove a folder only when it is empty. The check and the remove are one call, so a receipt that
 * `kb add` saves at the same time is never removed with the folder. A folder that is not empty
 * or is gone already stays as it is.
 */
export function removeIfEmpty(dir: string): void {
  try {
    rmdirSync(dir);
  } catch (error) {
    const code = errno(error);
    if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") throw error;
  }
}
