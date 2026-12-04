// The window of a session start: the stretch of the event log between the previous new start of a
// checkout and this one. What kb did by itself in that stretch is what the digest line and
// `kb status` report, once. Per machine, in .state/, never committed.
//
// A window has two places in the log (`LogMark`), not two times: events of one second still fall
// into exactly one window. A start takes the old end and reserves the new one in one locked step,
// so starts that run together never share an event. The window is kept for the session, so
// `kb status` in that session lists what the digest line counted, whatever runs after.
//
// The cursor is per checkout. A start in another checkout leaves it alone, so an action of one
// project is not used up by a start in another. An event is never in two windows of one checkout.

import { readFileSync } from "node:fs";
import { type LogMark, logEnd } from "./log.ts";
import { type Store, withLock, writeAtomic } from "./store.ts";

export interface Window {
  /** Where the window starts: the end of the window before it, or null when this checkout had none. */
  from: LogMark | null;
  to: LogMark;
  /** The time of the start that began the window before it, or null when there was none. */
  since: string | null;
  /** When this window was opened. */
  at: string;
}

interface State {
  /** The newest window of each checkout. */
  checkouts: Record<string, Window>;
  /** The window of each session, with the checkout it counted for. */
  sessions: Record<string, { checkout: string; window: Window }>;
}

const KEEP_MS = 7 * 86_400_000;
/** A window does not reach further back than this, so an old store does not read months of log. */
const REACH_MS = 40 * 86_400_000;
const statePath = (store: Store) => store.statePath("digest-windows.json");

function read(store: Store): State {
  try {
    const state = JSON.parse(readFileSync(statePath(store), "utf8")) as Partial<State>;
    return { checkouts: state.checkouts ?? {}, sessions: state.sessions ?? {} };
  } catch {
    return { checkouts: {}, sessions: {} };
  }
}

/**
 * Open the window of a new session start in a checkout: it runs from the end of the last window
 * of that checkout to the end of the log now. In one locked step the old end is read and the new
 * one is kept, so of two starts that run together each event belongs to one window. Null when
 * the lock could not be taken: the start then reports nothing of its own.
 */
export function openWindow(store: Store, checkout: string, session: string | undefined, now: Date = new Date()): Window | null {
  try {
    if (!store.exists()) return null;
    return (
      withLock(
        store.statePath("digest-lock"),
        () => {
          const state = read(store);
          const before = state.checkouts[checkout];
          const reach = before && now.getTime() - Date.parse(before.at) < REACH_MS;
          const window: Window = { from: reach ? before.to : null, to: logEnd(store), since: reach ? before.at : null, at: now.toISOString() };
          state.checkouts[checkout] = window;
          if (session) state.sessions[session] = { checkout, window };
          for (const [id, entry] of Object.entries(state.sessions)) if (now.getTime() - Date.parse(entry.window.at) > KEEP_MS) delete state.sessions[id];
          store.ensure();
          writeAtomic(statePath(store), JSON.stringify(state));
          return window;
        },
        { waitMs: 2000, staleMs: 30_000 },
      ) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * The window that `kb status` shows. In a session, the window that the start of that session
 * counted in this checkout. Else, and for a session that had none there (a resumed one, or one
 * started in another checkout), the newest window of the checkout.
 */
export function windowOf(store: Store, checkout: string, session?: string): Window | null {
  const state = read(store);
  const own = session !== undefined ? state.sessions[session] : undefined;
  return (own?.checkout === checkout ? own.window : undefined) ?? state.checkouts[checkout] ?? null;
}
