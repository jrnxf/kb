// The temp folders of the headless runs, and what lets a later run remove one that was left.
// A run that ends removes its own folder. A run that is ended with no cleanup leaves it, so each
// folder has a record in the state folder: its path, and the process that still needs it. First that
// is the starter, then the process group of its agent. A later run removes the folder only once
// that process or group has ended.
//
// An agent starts behind a gate (GATE): it waits until its starter has recorded its group. So no
// agent ever runs with a folder that no record holds.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type Store, writeAtomic } from "./store.ts";

/** The name of the folder of a recovery run starts with this. It holds the masked conversation. */
export const RECOVER_TMP = "kb-recover-";
/** The name of the folder of an audit run starts with this. */
export const AUDIT_TMP = "kb-audit-";

/** The state folder of the records, one file for each run folder. */
export const RUN_FOLDERS = "run-folders";

/** The first line of the shell of an agent. It goes on only when its starter writes a line (openGate). */
export const GATE = "read -r go || exit 1";

/** Let the agent go. A starter that ends the pipe with no line, or dies, stops the launch. */
export function openGate(stdin: { write(line: string): unknown; end(): unknown }): void {
  stdin.write("go\n");
  stdin.end();
}

interface FolderRecord {
  dir: string;
  /** The starter, while no agent runs yet. */
  pid?: number;
  /** The process group of the agent. */
  group?: number;
}

/** Signal 0 sends nothing: it only asks. A negative number asks for a process group. */
export const lives = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Record a new run folder, before anything is in it. `group` records the process group of its
 * agent, before the gate opens. `drop` ends the record, after the folder is gone.
 */
export function trackFolder(store: Store, dir: string): { group(group: number): void; drop(): void } {
  const path = store.statePath(join(RUN_FOLDERS, `${basename(dir)}.json`));
  const write = (record: FolderRecord) => writeAtomic(path, `${JSON.stringify(record)}\n`);
  write({ dir, pid: process.pid });
  return {
    group: (group) => write({ dir, group }),
    drop: () => rmSync(path, { force: true }),
  };
}

/** Remove each folder whose starter or agent group has ended, and its record. */
export function sweepFolders(store: Store): void {
  let names: string[];
  try {
    names = readdirSync(store.statePath(RUN_FOLDERS)).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  for (const name of names) {
    const path = store.statePath(join(RUN_FOLDERS, name));
    let record: FolderRecord;
    try {
      record = JSON.parse(readFileSync(path, "utf8")) as FolderRecord;
    } catch {
      continue;
    }
    const holder = typeof record?.group === "number" ? -record.group : record?.pid;
    if (typeof holder !== "number" || typeof record.dir !== "string" || lives(holder)) continue;
    removeLeftDir(record.dir);
    if (!existsSync(record.dir)) rmSync(path, { force: true });
  }
}

/**
 * Remove a run folder that was left, by the path on its record. The record is a file, so kb trusts
 * the path only when it can be such a folder: a real folder, not a link, of this user, directly in
 * the system temp folder, with the prefix of a run. Any other path stays. The removal takes a link
 * inside the folder away and never what the link points to.
 */
export function removeLeftDir(path: unknown): void {
  if (typeof path !== "string") return;
  try {
    if (resolve(path) !== path || dirname(path) !== realpathSync(tmpdir())) return;
    if (!basename(path).startsWith(RECOVER_TMP) && !basename(path).startsWith(AUDIT_TMP)) return;
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return;
    rmSync(path, { recursive: true, force: true });
  } catch {
    // gone already, or not removable: the OS clears it later
  }
}
