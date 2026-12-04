// The window of a session start: the stretch of the event log between the previous new start of a
// checkout and this one. What kb did by itself in that stretch is what the digest line and
// `kb status` report, once. Per machine, in .state/, never committed.
//
// A window has places in the log (`LogMark`), not times: events of one second still fall into
// exactly one window. A start takes the old end and reserves the new one in one locked step, so
// starts that run together never share an event. The window is kept for the session, so
// `kb status` in that session lists what the digest line counted, whatever runs after.
//
// A reservation is final only when the start has written its output (`settle`). A start that was
// killed first, or that could not print what it counted, gives its stretch back: the next start
// of the checkout counts it. So an action is never lost, and never counted twice.
//
// The cursor is per checkout. A start in another checkout leaves it alone, so an action of one
// project is not used up by a start in another. An event is never in two windows of one checkout.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { type LogMark, logEnd, markBeforeFirst } from "./log.ts";
import { type Store, withLock, writeAtomic } from "./store.ts";

/** A stretch of the log, from one place to another. */
export interface Stretch {
  from: LogMark;
  to: LogMark;
}

export interface Window {
  id: string;
  /**
   * The stretches that this window counts, oldest first. The last one ends where the window was
   * opened. Earlier ones are stretches that an earlier start gave back. With no earlier start in
   * the checkout, the one stretch starts at the first `did` event of the last FIRST_MS, or there is none.
   */
  stretches: Stretch[];
  /** The time of the start that began the window before it, or null when there was none. */
  since: string | null;
  /** When this window was opened. */
  at: string;
}

/** A reservation that its start has not yet made final. */
interface Open {
  window: Window;
  pid: number;
}

interface Checkout {
  /** The end of the newest reservation. The next window begins here. */
  cursor: LogMark;
  /** When that reservation was made. */
  at: string;
  /** The newest window, whatever became of it: what `kb status` shows with no session. */
  latest: Window;
  open: Open[];
  /** What starts that gave their window back left to count. */
  carry: { stretches: Stretch[]; since: string | null };
}

interface State {
  checkouts: Record<string, Checkout>;
  /** The window of each session, with the checkout it counted for. */
  sessions: Record<string, { checkout: string; window: Window }>;
}

/** A session keeps its window for this long. After it, `kb status --session` says the window is gone. */
export const KEEP_MS = 7 * 86_400_000;
/** A window does not reach further back than this, so an old store does not read months of log. */
const REACH_MS = 40 * 86_400_000;
/** A hook is killed after 5 seconds, so a reservation that is older than this has no owner. */
const PENDING_MS = 30_000;
const MAX_STRETCHES = 50;
/** How far back the first window of a checkout looks for what kb did by itself. */
const FIRST_MS = 7 * 86_400_000;
const statePath = (store: Store) => store.statePath("digest-windows.json");

const isMark = (value: unknown): value is LogMark => typeof value === "object" && value !== null && typeof (value as LogMark).file === "string" && typeof (value as LogMark).at === "number";
const isStretch = (value: unknown): value is Stretch => typeof value === "object" && value !== null && isMark((value as Stretch).from) && isMark((value as Stretch).to);
const isWindow = (value: unknown): value is Window => {
  const w = value as Window;
  return typeof w === "object" && w !== null && typeof w.id === "string" && typeof w.at === "string" && Array.isArray(w.stretches) && w.stretches.every(isStretch) && (w.since === null || typeof w.since === "string");
};
const isCheckout = (value: unknown): value is Checkout => {
  const c = value as Checkout;
  return typeof c === "object" && c !== null && isMark(c.cursor) && typeof c.at === "string" && isWindow(c.latest) && Array.isArray(c.open) && c.open.every((o) => isWindow(o?.window) && typeof o.pid === "number") && typeof c.carry === "object" && c.carry !== null && Array.isArray(c.carry.stretches) && c.carry.stretches.every(isStretch);
};

function read(store: Store): State {
  const state: State = { checkouts: {}, sessions: {} };
  try {
    const raw = JSON.parse(readFileSync(statePath(store), "utf8")) as { checkouts?: Record<string, unknown>; sessions?: Record<string, { checkout?: unknown; window?: unknown }> };
    // An entry of an older shape is dropped: its checkout then starts its count again.
    for (const [key, value] of Object.entries(raw.checkouts ?? {})) if (isCheckout(value)) state.checkouts[key] = value;
    for (const [id, entry] of Object.entries(raw.sessions ?? {})) if (typeof entry?.checkout === "string" && isWindow(entry.window)) state.sessions[id] = { checkout: entry.checkout, window: entry.window };
  } catch {
    // no file, or one that does not read: no window yet
  }
  return state;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Give a reservation back: what it counted goes to the next start of its checkout. */
function release(state: State, checkout: Checkout, entry: Open): void {
  checkout.open = checkout.open.filter((each) => each !== entry);
  const { window } = entry;
  if (window.stretches.length > 0) {
    checkout.carry = { stretches: [...checkout.carry.stretches, ...window.stretches].slice(-MAX_STRETCHES), since: checkout.carry.stretches.length > 0 ? checkout.carry.since : window.since };
  }
  for (const [id, own] of Object.entries(state.sessions)) if (own.window.id === window.id) delete state.sessions[id];
}

export interface OpenOptions {
  now?: Date;
  /** How long to wait for the lock of another start. */
  waitMs?: number;
  /** The process that owns the reservation. It is the one that settles it. */
  pid?: number;
}

/**
 * Open the window of a new session start in a checkout: it runs from the end of the last window
 * of that checkout to the end of the log now, and adds the stretches that earlier starts gave
 * back. In one locked step the old end is read and the new one is kept, so of two starts that run
 * together each event belongs to one window. The window is not final until `settle` says so.
 * Null when the lock could not be taken in `waitMs`: the start then reports nothing of its own.
 */
export function openWindow(store: Store, checkout: string, session: string | undefined, { now = new Date(), waitMs = 2000, pid = process.pid }: OpenOptions = {}): Window | null {
  try {
    if (!store.exists()) return null;
    return (
      withLock(
        store.statePath("digest-lock"),
        () => {
          const state = read(store);
          const before = state.checkouts[checkout];
          const reach = before && now.getTime() - Date.parse(before.at) < REACH_MS ? before : undefined;
          if (reach) {
            // A reservation whose process is gone, or that is too old to be running, never printed.
            for (const entry of [...reach.open]) if (!alive(entry.pid) || now.getTime() - Date.parse(entry.window.at) > PENDING_MS) release(state, reach, entry);
          }
          const end = logEnd(store);
          // With no earlier window, the count starts at the first thing kb did by itself in the last
          // week, so the first save of a new store is still reported.
          const first = reach ? null : markBeforeFirst(store, "did", new Date(now.getTime() - FIRST_MS));
          const stretches = reach ? [...reach.carry.stretches, { from: reach.cursor, to: end }].slice(-MAX_STRETCHES) : first ? [{ from: first, to: end }] : [];
          const since = reach ? (reach.carry.stretches.length > 0 ? reach.carry.since : null) ?? reach.at : null;
          const window: Window = { id: randomBytes(8).toString("hex"), stretches, since, at: now.toISOString() };
          state.checkouts[checkout] = { cursor: end, at: window.at, latest: window, open: [...(reach?.open ?? []), { window, pid }], carry: { stretches: [], since: null } };
          if (session) state.sessions[session] = { checkout, window };
          for (const [key, entry] of Object.entries(state.checkouts)) if (now.getTime() - Date.parse(entry.at) > REACH_MS) delete state.checkouts[key];
          for (const [id, entry] of Object.entries(state.sessions)) if (now.getTime() - Date.parse(entry.window.at) > REACH_MS) delete state.sessions[id];
          store.ensure();
          writeAtomic(statePath(store), JSON.stringify(state));
          return window;
        },
        { waitMs, staleMs: 30_000 },
      ) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * Make a window final (`keep`), or give it back, so that the next start of the checkout counts
 * what it counted. A start calls it after its output is written, and waits for the lock as long as
 * the hook can spare. When the lock cannot be taken in that time the reservation stays open, and
 * the next start gives it back: an action may then be counted twice, but no output is lost.
 */
export function settle(store: Store, checkout: string, window: Window, keep: boolean, waitMs: number): void {
  try {
    withLock(
      store.statePath("digest-lock"),
      () => {
        const state = read(store);
        const own = state.checkouts[checkout];
        const entry = own?.open.find((each) => each.window.id === window.id);
        if (!own || !entry) return;
        if (keep) own.open = own.open.filter((each) => each !== entry);
        else release(state, own, entry);
        writeAtomic(statePath(store), JSON.stringify(state));
      },
      { waitMs, staleMs: 30_000 },
    );
  } catch {
    // the next start decides
  }
}

/**
 * The window that `kb status` shows. In a session, the window that the start of that session
 * counted in this checkout, and `expired` when the session is older than the window is kept: the
 * window of another session must not stand in for it. Else, and for a session that had none there
 * (a resumed one, or one started in another checkout), the newest window of the checkout.
 */
export function windowOf(store: Store, checkout: string, session?: string, now: Date = new Date()): { window: Window | null; expired: boolean } {
  const state = read(store);
  const own = session !== undefined ? state.sessions[session] : undefined;
  if (own?.checkout === checkout) return now.getTime() - Date.parse(own.window.at) > KEEP_MS ? { window: null, expired: true } : { window: own.window, expired: false };
  return { window: state.checkouts[checkout]?.latest ?? null, expired: false };
}
