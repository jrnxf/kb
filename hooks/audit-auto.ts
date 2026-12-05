// The weekly audit that a session start runs by itself. The SessionStart hook starts this file in a
// detached process and does not wait for it (startAutoAudit). It runs the audit agent of one scope
// (cli/audit-run.ts), then applies each rewrite and keep. A trash, a merge and a promote wait for
// the user on the audit page: a trash or a merge takes a note out of the index, and a promote writes
// a shared instruction file. The Apply writes the same receipt as a page Apply, and one `did` line
// names `kb audit undo <apply-id>`.
//
// When it runs: at most once per `auditEveryDays` (local.json, 7 by default, 0 turns it off) per
// scope and machine, counted from the last weekly run, proposal or Apply of the scope. Only when the
// scope has a reason: a stale note or a hidden one. Never while an Apply of the scope waits for an
// undo, and at most PER_DAY runs per machine and day. After FAILURES failed runs in a row, a scope
// waits for the user (`kb status`) until a proposal of the user.
//
// One runner per machine: a lock folder (takeLock). The run's token goes with its proposal, so the
// runner applies only its own, and the proposal is saved only while the audit of the scope is as it
// was when the run started (cli/main.ts autoPropose). No process signals a process that it did not
// start: the runner ends its own agent after RUN_MS, and what is left of its process group when its
// shell ends. The agent also ends by itself at MAX_TURNS.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Audit, SEEN_FILE, applyAuto, auditBase, blockedBy, noteRevs, readAudit } from "../cli/audit.ts";
import { type Agent, NOTHING, PROPOSED, READ_FILE, RUN_ENV, endedWith, launch, readResult, runState, saidIn } from "../cli/audit-run.ts";
import { logEvent } from "../cli/log.ts";
import { RECOVER_ENV } from "../cli/recovery.ts";
import { cachedStaleCount } from "../cli/stale.ts";
import { maskSecrets } from "../cli/secrets.ts";
import { Store, dropLock, takeLock, writeAtomic } from "../cli/store.ts";
import type { AuditResult } from "../cli/wire.ts";
import { nowIso } from "../cli/write.ts";

/** At most this many weekly runs per machine and day (local time). */
export const PER_DAY = 3;
/** A scope whose run failed this many times in a row waits for the user. */
export const FAILURES = 2;
/** A run that takes longer is ended by its runner. A measured run took a few minutes. */
const RUN_MS = 15 * 60_000;
/** One runner per machine: a lock folder, which holds its process id. */
const LOCK = "audit-auto-lock";
/** When each scope last ran on this machine, its failures, and the runs of the day. */
const STATE = "audit-auto.json";
/** What the runner and its runs printed. Cut to its last LOG_KEEP bytes at each start. */
export const LOG = "audit-auto.log";
const LOG_KEEP = 64 * 1024;
const DAY_MS = 86_400_000;

export interface AutoState {
  /** The local day of `runs`, as YYYY-MM-DD. */
  day?: string;
  runs?: number;
  scopes: Record<string, { started: string; failures?: number; error?: string }>;
}

export function readState(store: Store): AutoState {
  try {
    const raw = JSON.parse(readFileSync(store.statePath(STATE), "utf8")) as AutoState;
    return { ...raw, scopes: { ...raw.scopes } };
  } catch {
    return { scopes: {} };
  }
}

const writeState = (store: Store, state: AutoState) => writeAtomic(store.statePath(STATE), `${JSON.stringify(state, null, 2)}\n`);

const localDay = (now: Date) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

/** The runs of the day so far. */
const runsToday = (state: AutoState, now: Date) => (state.day === localDay(now) ? (state.runs ?? 0) : 0);

/**
 * The error of a scope that failed FAILURES times in a row, while no proposal of the user came
 * after it. Then the scope waits for the user, and no weekly run starts.
 */
export function failedOut(state: AutoState, scope: string, audit: Audit | undefined): string | undefined {
  const entry = state.scopes[scope];
  if (!entry || (entry.failures ?? 0) < FAILURES) return undefined;
  if (audit && !audit.auto && audit.created >= entry.started) return undefined;
  return entry.error ?? "no error text";
}

/** Why the scope has a reason for an audit: a note that may be stale, or a note hidden from the index. An unknown count is no reason. */
export interface Signal {
  stale: number | null;
  hidden: number;
}

/**
 * True when the weekly run of the scope is due now. A cheap read of three small state files, for
 * the session start. The runner asks again under its lock.
 */
export function due(store: Store, scope: string, signal: Signal, now = new Date()): boolean {
  return dueWith(store, scope, signal, now) !== null;
}

/** As due, but it gives the audit of the scope that it read, so the run holds to that one. */
function dueWith(store: Store, scope: string, signal: Signal, now: Date): { audit: Audit | undefined } | null {
  const every = store.config().auditEveryDays;
  if (every <= 0) return null;
  if ((signal.stale ?? 0) <= 0 && signal.hidden <= 0) return null;
  const state = readState(store);
  if (runsToday(state, now) >= PER_DAY) return null;
  // The last weekly run, proposal or Apply of the scope on this machine: a user who audited this week has no need of it.
  // The mark of the last weekly run comes first, because it is the common reason and needs no audit file.
  const recent = (at: string | undefined) => !!at && now.getTime() - Date.parse(at) < every * DAY_MS;
  if (recent(state.scopes[scope]?.started)) return null;
  const audit = readAudit(store, scope);
  if (recent(audit?.created) || recent(audit?.result?.at)) return null;
  if (blockedBy(audit) || failedOut(state, scope, audit)) return null;
  return runState(store, scope)?.status !== "running" ? { audit } : null;
}

/**
 * Start the runner for the scope in its own process group, with no pipe to the hook, and return at
 * once. The hook does not wait for it: Claude Code ends the hook, and the runner goes on.
 */
export function startAutoAudit(store: Store, scope: string, root: string | null, signal: Signal): boolean {
  try {
    const log = openSync(store.statePath(LOG), "a");
    const child = spawn(process.execPath, [join(import.meta.dir, "audit-auto.ts"), "--scope", scope, ...(root ? ["--root", root] : []), "--stale", String(signal.stale ?? -1), "--hidden", String(signal.hidden)], {
      detached: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, KB_HOME: store.home },
    });
    closeSync(log);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * The scope whose weekly run is due at this start, with its signal, or null. The repo's scope comes
 * first, then the global notes, so a user who works only in repos still gets the global audit.
 * `stale` is the cached count of this scope, `hidden` the notes that the index here has no room for.
 */
export function dueScope(store: Store, repo: { scope: string | null; root: string | null }, stale: number | null, hidden: { repo: number; global: number }, now = new Date()): { scope: string; root: string | null; signal: Signal } | null {
  if (store.config().auditEveryDays <= 0) return null;
  if (repo.scope) {
    const signal: Signal = { stale, hidden: hidden.repo };
    if (due(store, repo.scope, signal, now)) return { scope: repo.scope, root: repo.root, signal };
  }
  // In a repo, the stale count of the global notes is a second read of the cache, so it waits until the repo scope is not due.
  const global: Signal = { stale: repo.scope ? (cachedStaleCount(store, null, null)?.notes ?? null) : stale, hidden: hidden.global };
  return due(store, "global", global, now) ? { scope: "global", root: null, signal: global } : null;
}

/** The agent that runs now. A runner that is stopped ends it through its own handle. */
let running: Agent | null = null;

/** End the agent's process group: the shell that the runner started, and the agent in it. */
function endAgent(child: Agent): void {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // it ended already
  }
}

/** One line for the log and for `kb status`: never more than 200 characters, and masked. */
const oneLine = (text: string) => maskSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 200) || "no error text";

const count = (n: number, noun: string) => `${n} ${n === 1 ? noun : `${noun}s`}`;

/** The did line of an Apply: what it changed. */
export function didWhat(scope: string, result: AuditResult): string {
  const parts = [
    result.rewritten.length ? `rewrote ${count(result.rewritten.length, "note")}` : "",
    result.merged.length ? `merged ${count(result.merged.reduce((n, m) => n + 1 + m.trashed.length, 0), "note")} into ${result.merged.length}` : "",
    result.trashed.length ? `trashed ${count(result.trashed.length, "note")}` : "",
    result.checked.length ? `checked ${count(result.checked.length, "note")}` : "",
  ].filter(Boolean);
  return `The weekly audit of ${scope} ${parts.join(", ") || "changed nothing"}.`;
}

export interface AutoOutcome {
  scope: string;
  status: "applied" | "nothing" | "failed" | "skipped";
  applyId?: string;
  error?: string;
  cost?: number;
  seconds?: number;
}

/**
 * One weekly run of the scope: check that it is due, run the agent, apply its safe picks. Returns
 * what it did, for the log and the tests. `clock` gives the time at each read, and `runMs` how long
 * the agent may take.
 */
export async function runAutoAudit(store: Store, { scope, root, signal, clock = () => new Date(), runMs = RUN_MS }: { scope: string; root: string | null; signal: Signal; clock?: () => Date; runMs?: number }): Promise<AutoOutcome> {
  const skipped: AutoOutcome = { scope, status: "skipped" };
  if (process.env[RUN_ENV] || process.env[RECOVER_ENV] || !store.exists()) return skipped;
  // A runner that died leaves its lock, which the next one takes over. A live runner ends its agent after runMs.
  const lock = store.statePath(LOCK);
  const lockToken = takeLock(lock, { waitMs: 0, staleMs: runMs + 5 * 60_000 });
  if (lockToken === undefined) return skipped;
  try {
    trimLog(store);
    // The run holds to the audit that it found due: a proposal that the user saves after this read stays (autoPropose).
    const found = dueWith(store, scope, signal, clock());
    if (!found) return skipped;
    const base = auditBase(found.audit);
    // The run is counted before the spawn: a runner that dies still used its day and its week.
    const state = readState(store);
    const now = clock();
    const started = nowIso();
    const before = state.scopes[scope];
    state.day = localDay(now);
    state.runs = runsToday(state, now) + 1;
    state.scopes[scope] = { ...before, started };
    writeState(store, state);
    const token = randomBytes(9).toString("hex");
    const begin = performance.now();
    let outcome: AutoOutcome;
    try {
      // What the agent reads: a note that changes after this differs from its proposal, and the Apply leaves it.
      writeAtomic(store.statePath(READ_FILE), `${JSON.stringify({ token, revs: noteRevs(store, scope) })}\n`);
      rmSync(store.statePath(SEEN_FILE), { force: true });
      const run = launch(store, scope, root ?? undefined, { token, base });
      if (!run.child) return skipped;
      running = run.child;
      // The run reads only what its own child gave: its exit code and its own log.
      let code: number | null = null;
      const ended = await new Promise<boolean>((done) => {
        const timer = setTimeout(() => done(false), runMs);
        void run.child!.exited.then((exit) => {
          code = exit;
          clearTimeout(timer);
          done(true);
        });
      });
      running = null;
      // At each end, not only at the time limit: a shell that died alone leaves its agent, with no limit.
      endAgent(run.child);
      const log = run.state.log;
      if (!ended) {
        // The shell did not write the exit code, nor remove the run folder: the runner does both.
        writeFileSync(`${log}.exit`, "137\n");
        if (run.dir) rmSync(run.dir, { recursive: true, force: true });
      }
      const result = readResult(log);
      const seconds = Math.round((performance.now() - begin) / 1000);
      const cost = result?.cost;
      const audit = readAudit(store, scope);
      const mine = audit?.auto === token && !audit.result;
      if (!ended) outcome = { scope, status: "failed", error: `the run was stopped after ${runMs / 60_000} minutes` };
      else if (mine && !endedWith(log, PROPOSED, code)) {
        // An agent that failed after its proposal may have proposed less than it meant to: the user picks.
        outcome = { scope, status: "failed", error: `the agent saved a proposal but did not end its run cleanly, so the proposal waits for your picks` };
      } else if (mine) {
        const applied = applyAuto(store, scope, token);
        outcome = { scope, status: "applied", ...(applied.applyId ? { applyId: applied.applyId } : {}) };
        if (applied.applyId) logEvent(store, { ev: "did", kind: "audit", op: applied.applyId, what: didWhat(scope, applied), command: `kb audit undo ${applied.applyId}` });
      } else if (endedWith(log, NOTHING, code)) outcome = { scope, status: "nothing" };
      else outcome = { scope, status: "failed", error: oneLine(saidIn(log, false) || "the run ended with no proposal") };
      outcome = { ...outcome, ...(cost !== undefined ? { cost } : {}), seconds };
    } catch (error) {
      outcome = { scope, status: "failed", error: oneLine(error instanceof Error ? error.message : String(error)) };
    }
    // A failure counts toward FAILURES. A run that worked starts the count again.
    const after = readState(store);
    const entry = after.scopes[scope] ?? { started };
    after.scopes[scope] = outcome.status === "failed" ? { ...entry, failures: (entry.failures ?? 0) + 1, error: outcome.error } : { started: entry.started };
    writeState(store, after);
    return outcome;
  } finally {
    dropLock(lock, lockToken);
  }
}

/** Keep the log short: only its end. */
function trimLog(store: Store): void {
  const path = store.statePath(LOG);
  try {
    const text = readFileSync(path, "utf8");
    if (text.length > LOG_KEEP) writeFileSync(path, text.slice(-LOG_KEEP));
  } catch {
    // no log yet
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  // A runner that is stopped ends its agent too. One that is killed cannot: the agent ends at its turn limit.
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.on(signal, () => {
      if (running) endAgent(running);
      process.exit(1);
    });
  }
  try {
    const store = new Store();
    const stale = Number(flag("--stale") ?? -1);
    const outcome = await runAutoAudit(store, { scope: flag("--scope") ?? "global", root: flag("--root") ?? null, signal: { stale: stale < 0 ? null : stale, hidden: Number(flag("--hidden") ?? 0) } });
    if (outcome.status !== "skipped") {
      const cost = outcome.cost !== undefined ? `, $${outcome.cost.toFixed(2)}` : "";
      console.log(`${nowIso()} ${outcome.scope}: ${outcome.status}${outcome.applyId ? ` ${outcome.applyId}` : ""}${outcome.seconds !== undefined ? `, ${outcome.seconds} s` : ""}${cost}${outcome.error ? `, ${outcome.error}` : ""}`);
    }
  } catch (error) {
    console.error(`${nowIso()} the weekly audit runner failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(0);
}
