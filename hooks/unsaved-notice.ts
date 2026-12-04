// The measure that says which sessions that ended with no checkpoint are worth a recovery, and the
// count of them. Kept out of status.ts, so that file only gathers the items.

import { statSync } from "node:fs";
import { type SessionSize, type UnsavedSession, allUnsaved, endedHere, forgetUnsaved, recordWorth } from "../cli/session.ts";
import type { Store } from "../cli/store.ts";
import { worthRecovering } from "./transcript.ts";

/**
 * A session under this floor has nothing to recover. The reader counts no slash command without
 * arguments and no /kb:recover turn, so a session that only cleared, or only recovered another
 * session, is under it. An autonomous run has one prompt and learns from its errors, so three
 * failed tool calls are enough with any number of prompts. Parallel calls that fail are one, and
 * a call that did not run is none: one error must not make a short run worth a recovery.
 */
const MIN_PROMPTS = 2;
const MIN_CHARS = 3000;
export const MIN_FAILED = 3;
const worth = (size: SessionSize) => (size.prompts >= MIN_PROMPTS && size.chars >= MIN_CHARS) || (size.failed ?? 0) >= MIN_FAILED;

/**
 * A transcript above this size is worth recovering, and no session start reads it. A long session
 * reaches 30 MB and more, and the hook that reads it is killed with no notes for the session.
 */
export const PARSE_LIMIT = 2 * 1024 * 1024;
/** The time the whole step may take. The SessionStart hook has 5 seconds for all its work. */
export const BUDGET_MS = 300;
/** Sessions in other directories are listed from this count on. Fewer are not worth a line in every project. */
export const ELSEWHERE_FLOOR = 5;

/**
 * If a session is worth recovering, or null when this start cannot say. The first time a session
 * is found worth it, the log gets its `unsaved` line.
 */
function worthIt(store: Store, entry: UnsavedSession, inTime: () => boolean): boolean | null {
  // Measured once, then kept in the mark. A mark that an older kb measured has no line in the log yet.
  if (entry.size) {
    if (worth(entry.size) && !entry.logged) recordWorth(store, entry.session, entry.size);
    return worth(entry.size);
  }
  let bytes: number;
  try {
    // A session that went on after a checkpoint: only the part after it counts.
    bytes = statSync(entry.transcript).size - (entry.offset ?? 0);
  } catch {
    return null;
  }
  if (bytes > PARSE_LIMIT) {
    if (!entry.logged) recordWorth(store, entry.session);
    return true;
  }
  // Out of time: the mark stays as it is, and a later start measures it.
  if (!inTime()) return null;
  const size = worthRecovering(entry.transcript, entry);
  // The transcript is there and this read failed. Keep the mark: a later start measures it.
  if (!size) return null;
  if (worth(size)) recordWorth(store, entry.session, size);
  return worth(size);
}

/**
 * Measure the sessions that have no size yet, while there is time, and forget the short ones.
 * Returns how many are known to be worth a recovery, and how many it forgot.
 */
export function settle(store: Store, entries: UnsavedSession[], inTime: () => boolean): { worth: number; forgotten: number } {
  const result = { worth: 0, forgotten: 0 };
  for (const entry of entries) {
    try {
      const known = worthIt(store, entry, inTime);
      if (known) result.worth++;
      // A short session is forgotten: it has nothing to save.
      else if (known === false && forgetUnsaved(store, entry.session, "short")) result.forgotten++;
    } catch {
      // one mark that cannot be handled does not stop the others
    }
  }
  return result;
}

/** The sessions that ended with no checkpoint and are worth a recovery, here and in other directories. */
export interface Lost {
  here: number;
  /** 0 when `elsewhere` was not asked for, or the time ran out before it was measured. */
  elsewhere: number;
}

/**
 * How many sessions /kb:recover can save: those of this directory or checkout, and, when asked,
 * those of other directories. The sessions here are measured first, and the others get the time
 * that is left. `session` is the session that runs: it is live, so it is never one to recover.
 * A caller that does not need the other directories leaves `elsewhere` off, so no transcript of
 * another directory is read. `entries` are the marks the caller read already.
 *
 * Never throws, and never takes much longer than `budget`. A store that cannot be read gives 0.
 */
export function lostSessions(store: Store, cwd: string, root: string | null, { session, elsewhere = false, budget = BUDGET_MS, now = () => performance.now(), entries }: { session?: string; elsewhere?: boolean; budget?: number; now?: () => number; entries?: UnsavedSession[] } = {}): Lost {
  const lost: Lost = { here: 0, elsewhere: 0 };
  try {
    const start = now();
    const inTime = () => now() - start < budget;
    // `entries`: marks that the caller read once for every kind, so each session is sorted once.
    const all = (entries ?? allUnsaved(store)).filter((entry) => entry.session !== session);
    const here = endedHere(cwd, root);
    lost.here = settle(store, all.filter(here), inTime).worth;
    if (elsewhere) lost.elsewhere = settle(store, all.filter((entry) => !here(entry)), inTime).worth;
  } catch {
    // A store that cannot be read or written gives no count. The session still gets its notes.
  }
  return lost;
}
