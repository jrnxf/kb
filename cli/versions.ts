// The text a note had before kb changed it by itself, so one command takes the change back.
// `kb add --auto` keeps the old text of a note it updates. `kb revert <id> <version>` writes it back.
// The copies are per machine, in .state/versions/, and age out with the trash.

import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { KbError, parseNote } from "./note.ts";
import type { Store } from "./store.ts";
import { writeAtomic } from "./store.ts";

const VERSIONS = "versions";

/** A kept version: the file as it was, and the file as kb wrote it. */
interface Kept {
  before: string;
  after: string;
}

const dirOf = (store: Store, id: string) => store.statePath(join(VERSIONS, id));
const pathOf = (store: Store, id: string, version: string) => join(dirOf(store, id), `${version}.json`);

/**
 * Keep the text of a note before kb changed it, and the text kb wrote. Returns the name of the
 * version, which `kb revert` takes. The name is the time, so two in one second get a suffix.
 */
export function keepVersion(store: Store, id: string, before: string, after: string, now = new Date()): string {
  const dir = dirOf(store, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
  let version = base;
  for (let n = 2; existsVersion(store, id, version); n++) version = `${base}-${n}`;
  writeAtomic(pathOf(store, id, version), JSON.stringify({ before, after } satisfies Kept));
  return version;
}

function existsVersion(store: Store, id: string, version: string): boolean {
  try {
    readFileSync(pathOf(store, id, version));
    return true;
  } catch {
    return false;
  }
}

/**
 * Write back the text that a note had before the change of `version`. Refused when the note
 * changed after that change: a revert then would lose the newer text. The version goes after the
 * revert, so a second revert cannot run.
 */
export function revertVersion(store: Store, id: string, version: string): { path: string } {
  if (!/^[0-9TZ-]+$/.test(version)) throw new KbError(`no version "${version}" of ${id}`);
  let kept: Kept;
  try {
    kept = JSON.parse(readFileSync(pathOf(store, id, version), "utf8")) as Kept;
  } catch {
    throw new KbError(`no version ${version} of ${id} on this machine. It was reverted already, or it aged out with the trash.`);
  }
  const note = store.find(id);
  if (!note || note.trashed) throw new KbError(`${id} is not an active note. Restore it first, with kb restore ${id}.`);
  const now = readFileSync(note.path, "utf8");
  if (now !== kept.after) {
    throw new KbError(`${id} changed after kb wrote it, so a revert would lose that change. Nothing was written. \`kb show ${id}\` prints the note now. The text before kb's change is in ${pathOf(store, id, version)}.`);
  }
  const path = store.writeNote(parseNote(kept.before));
  rmSync(pathOf(store, id, version), { force: true });
  return { path };
}

/** Remove the versions older than `days`, by the time in their name. */
export function pruneVersions(store: Store, days: number, now = Date.now()): void {
  const root = store.statePath(VERSIONS);
  const at = now - days * 86_400_000;
  if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) return; // a number of days that no date can hold: nothing is old enough
  const oldest = new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
  let ids: string[];
  try {
    ids = readdirSync(root);
  } catch {
    return; // kb never kept a version on this machine
  }
  for (const id of ids) {
    let names: string[] = [];
    try {
      names = readdirSync(join(root, id));
    } catch {
      continue;
    }
    for (const name of names) if (name.slice(0, oldest.length) < oldest) rmSync(join(root, id, name), { force: true });
    if (readdirSync(join(root, id)).length === 0) rmSync(join(root, id), { recursive: true, force: true });
  }
}
