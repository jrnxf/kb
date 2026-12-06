// What a recovery of a past session leaves on this machine, in the state folder. A recovery saves
// the knowledge of a session that ended with no /kb:save: a session start runs one by itself
// (hooks/recover-run.ts), and /kb:recover runs one when the user types it.
// - recovered/<session>.json: the notes it wrote and the verdicts it gave, so `kb trash --recovered-from` takes it back.
// - recover-claims/<session>.json: the claim of the runner whose helper works on the session now.
// - recover-attempts/<session>.json: the attempts of the automatic run on one mark, and its last error.
// - recover-rules/<session>.json: the rules it found, which wait for the user's yes.
// - recover-count.json: how many automatic runs started today.
// Nothing here is synced: a recovery is of a transcript on this machine.

import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { type Verdict, judgedNotes, logEvent, readLog } from "./log.ts";
import { underLock } from "./audit.ts";
import { KbError } from "./note.ts";
import { repoRoot } from "./repos.ts";
import { resolveRepo } from "./scope.ts";
import { ATTEMPTS, CLAIMS, type UnsavedSession, isDir, isLive, markSaved, putBack, sameTime, sessionFile, takeMark, unsavedSession, worthSize } from "./session.ts";
import { recordVerdicts } from "./stale.ts";
import { type Store, withLock, writeAtomic } from "./store.ts";
import { isoTime, moveNotes, nowIso, revertChange } from "./write.ts";

/**
 * Set in the environment of an automatic recovery run. Its own SessionStart starts no recovery and
 * its SessionEnd leaves no mark, should a kb hook run in it at all.
 */
export const RECOVER_ENV = "KB_RECOVER_RUN";
/** The session that the run recovers: its `kb add` must name it in `--recovered-from`. */
export const RECOVER_SESSION_ENV = "KB_RECOVER_SESSION";
/** The run's own folder: the only folder that `kb add --file` reads in the run. */
export const RECOVER_DIR_ENV = "KB_RECOVER_DIR";
/** The checkout of the old session, or empty when it is gone. kb takes it in place of `--repo`. */
export const RECOVER_REPO_ENV = "KB_RECOVER_REPO";
/** The token of the runner's claim. A write of the run needs the claim to still hold it (runFence). */
export const RECOVER_TOKEN_ENV = "KB_RECOVER_TOKEN";
/** The end of the session in the mark that the runner read. Each write of the run is verified then. */
export const RECOVER_ENDED_ENV = "KB_RECOVER_ENDED";

/**
 * A command runs inside an automatic recovery when any of the variables that its runner sets has a
 * value. Not only RECOVER_ENV: a command that lost one of them must not take the path of a
 * /kb:recover and skip the limits and the fence of a run. An incomplete set then writes nothing (runFence).
 */
export const inRecoveryRun = () => [RECOVER_ENV, RECOVER_SESSION_ENV, RECOVER_TOKEN_ENV, RECOVER_ENDED_ENV].some((name) => Boolean(process.env[name]));

/** What a `kb` command in a run may be: read notes, and write the notes of that one recovery. */
const RUN_COMMANDS = ["add", "search", "show", "help", "--help", "-h"];

/**
 * The limits of a `kb` command inside an automatic run (inRecoveryRun). Claude Code lets the run
 * call `kb search`, `kb show` and `kb add` only, and these limits hold whatever flags it passes:
 * - no other command, so the run trashes, reverts and syncs nothing;
 * - no `--repo`: kb takes the checkout of the old session from RECOVER_REPO_ENV, so the run names
 *   no path outside its folder;
 * - `kb add` writes only for this session (`--recovered-from`, so each note is unconfirmed and on
 *   the undo list) and reads its JSON only from a file in the run's folder, never stdin;
 * - `kb show` and `kb search` read as a check: a run that reads a note to judge it is no use of it.
 * The run gives no verdict by itself: it names them in its answer, and its runner records them.
 * `kb show` prints no changed lines in a run (cmdShow): a diff of the repo can hold a secret.
 * It sets the repo flag to that checkout.
 */
export function checkRunCommand(command: string | undefined, flags: Map<string, unknown>): void {
  if (!inRecoveryRun()) return;
  if (command === undefined || !RUN_COMMANDS.includes(command)) {
    throw new KbError(`${command ? `kb ${command}` : "kb with no command"} is not open to an automatic recovery. It runs \`kb search\`, \`kb show\` and \`kb add\` only.`);
  }
  if (flags.has("repo")) throw new KbError("an automatic recovery passes no --repo: kb knows the checkout of the old session.");
  const repo = process.env[RECOVER_REPO_ENV];
  // With the checkout gone, the run's folder is no repo, so its notes are global or name their scope.
  flags.set("repo", repo || process.env[RECOVER_DIR_ENV] || ".");
  if (command === "show" || command === "search") flags.set("check", true);
  if (command !== "add") return;
  const session = process.env[RECOVER_SESSION_ENV];
  if (!session || flags.get("recovered-from") !== session) throw new KbError(`an automatic recovery writes with \`--recovered-from ${session ?? "<session>"}\`, the session it recovers.`);
  const file = flags.get("file");
  const dir = process.env[RECOVER_DIR_ENV];
  if (typeof file !== "string" || !dir) throw new KbError("an automatic recovery passes its note with `--file <path>` in its own folder, not stdin.");
  let path: string;
  try {
    path = realpathSync(resolve(file));
  } catch {
    throw new KbError(`cannot read --file ${file}: no such file`);
  }
  const top = realpathSync(dir);
  if (!path.startsWith(`${top}/`)) throw new KbError(`an automatic recovery reads --file only in its own folder, ${top}.`);
}

/** tidyTrash prunes this folder by name (cli/write.ts). */
const LEDGERS = "recovered";
const RULES = "recover-rules";
const COUNT = "recover-count.json";

function readFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** A random id for one operation, such as one recovery. */
export const operationId = () => randomBytes(6).toString("hex");

// --- The list of notes that a recovery wrote ---

export interface LedgerEntry {
  id: string;
  /** `created`: the trash takes it back. `updated`: `kb revert` writes the old text back. */
  change: "created" | "updated";
  /** For an update: what `kb revert` takes to write back the text from before it. */
  op?: string;
  /**
   * For a new note: the SHA-256 of the exact bytes that the recovery wrote. The undo trashes the
   * note only while the file holds those bytes, so an edit, a confirm or a later write stays.
   */
  sha256?: string;
  /** The automatic run that wrote it (RECOVER_ENV). A /kb:recover beside it has none. */
  run?: string;
  at: string;
  /** Taken back by `kb trash --recovered-from`. */
  done?: true;
}

/** A verdict that a recovery gave on a note that loaded in the session. */
export interface LedgerVerdict {
  id: string;
  verdict: Verdict;
  /** The automatic run that gave it. */
  run: string;
  /** The time and the scope that the log has for it, so the undo can name the same line. */
  ended: string;
  scope: string;
  /** Taken back by `kb trash --recovered-from`. */
  done?: true;
}

export interface Ledger {
  session: string;
  entries: LedgerEntry[];
  verdicts?: LedgerVerdict[];
  /** When `kb trash --recovered-from` took back every entry. */
  undone?: string;
}

export const readLedger = (store: Store, session: string) => readFile<Ledger>(sessionFile(store, LEDGERS, session));

/** The hash that a list entry keeps of the bytes of a note. */
export const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * Run `fn` while this process holds the lock of the recovery lists. `kb add --recovered-from` holds
 * it from the list entry to the note write, and the undo holds it for its whole run, so an undo
 * never reads a list between an entry and its write. Inside it, a write takes the git lock: the
 * order is always this lock first, then the git lock.
 */
export function withLedgerLock<T>(store: Store, fn: () => T): T {
  const result = withLock(store.statePath("recover-ledger-lock"), () => ({ value: fn() }), { waitMs: 10_000, staleMs: 600_000 });
  if (result === undefined) throw new KbError("another kb command holds the list of a recovery, so kb changed nothing. Try again.");
  return result.value;
}

/**
 * Add one write of a recovery to the list of its session. `kb add --recovered-from` calls it under
 * the lock of the lists, before it writes the note: a write that stops half way is still on the
 * list, and the undo sees that its note never landed. A note that the recovery wrote before keeps
 * its first entry, and an update adds its own.
 */
export function recordInLedger(store: Store, session: string, entry: Omit<LedgerEntry, "at">): void {
  const ledger = readLedger(store, session) ?? { session, entries: [] };
  ledger.entries.push({ ...entry, at: nowIso() });
  delete ledger.undone;
  writeAtomic(sessionFile(store, LEDGERS, session), `${JSON.stringify(ledger, null, 2)}\n`);
}

// --- The verdicts of a recovery ---

/**
 * The notes that a recovery of a session in `scope` may judge, by id with the title: the active
 * notes of that repo and the global ones. A session can open a note of another repo, and a run
 * that reads only this session must not flag it there.
 */
const judgeable = (store: Store, scope: string) => new Map(store.notes().filter((n) => n.scope === "global" || n.scope === scope).map((n) => [n.id, n.title]));

/**
 * The notes that loaded in the session and that it gave no verdict on, as the log says: the ones a
 * live save judges (step 5 of the save skill). A body or a brief at a start, a `kb show` for a
 * task, and a trigger. An index line is no load, and a search names no note. Only what loaded in
 * the part that the run reads: up to the end of the mark, and of a session that saved and went on,
 * from the save. Only what `judgeable` names.
 */
export function loadedNotes(store: Store, mark: UnsavedSession, scope: string): { id: string; title: string }[] {
  const events = readLog(store, { session: mark.session });
  const judged = judgedNotes(events);
  // The log has whole seconds, and a mark may have more. An event in the second of an edge counts.
  const second = (time: string) => Math.floor(Date.parse(time) / 1000);
  const from = mark.since ? second(mark.since) : 0;
  const to = second(mark.ended);
  const ids = new Set(
    events
      .filter((e) => second(e.t) >= from && second(e.t) <= to)
      .flatMap((e) => (e.ev === "fire" || (e.ev === "show" && e.why === "task" && !e.trashed) ? [e.note] : e.ev === "start" ? [...(e.bodies ?? []), ...(e.briefs ?? [])] : [])),
  );
  const own = judgeable(store, scope);
  return [...ids].flatMap((id) => {
    const title = own.get(id);
    return title === undefined || judged.has(id) ? [] : [{ id, title }];
  });
}

/**
 * Record the verdicts of a recovery, with the code of `kb verdict`. Each is on the list of the
 * session before it is in the log, so the undo takes it back. The log has it in the session that
 * was read and at its end, never at today: a "wrong" of an old text does not count against a note
 * that was checked since. A "helped" here confirms no note: only a live session or a person does.
 * Returns how many it recorded.
 */
export function recordRecoveryVerdicts(store: Store, mark: UnsavedSession, run: string, scope: string, verdicts: { id: string; verdict: Verdict }[]): number {
  if (verdicts.length === 0) return 0;
  return withLedgerLock(store, () => {
    // Checked again: a note can move to another repo, or to the trash, while the run works.
    const own = judgeable(store, scope);
    const given = verdicts.filter((v) => own.has(v.id));
    if (given.length === 0) return 0;
    const ledger = readLedger(store, mark.session) ?? { session: mark.session, entries: [] };
    ledger.verdicts = [...(ledger.verdicts ?? []), ...given.map((v) => ({ ...v, run, ended: mark.ended, scope }))];
    delete ledger.undone;
    writeAtomic(sessionFile(store, LEDGERS, mark.session), `${JSON.stringify(ledger, null, 2)}\n`);
    const events = given.map((v) => ({ ev: "verdict" as const, note: v.id, verdict: v.verdict, session: mark.session, scope, recovery: run }));
    if (!recordVerdicts(store, events, new Date(mark.ended))) throw new KbError("kb could not write its log");
    return given.length;
  });
}

export interface Undo {
  session: string;
  /** The notes whose verdict of the recovery was taken back now. */
  unjudged: string[];
  trashed: string[];
  reverted: string[];
  /** Taken back before, by an earlier run of the command. */
  before: string[];
  /** Not taken back, and why. The note and its old text stay as they are. */
  refused: { id: string; why: string }[];
}

/** Why the undo keeps a new note. */
const keptNew = (id: string) => `${id} changed after the recovery wrote it (an edit, a confirm or a later write), so kb keeps it. \`kb show ${id}\` prints it, and \`kb trash ${id}\` trashes it.`;

/**
 * Take back what the recovery of one session wrote, and nothing else: each verdict it gave stops
 * counting, each note it created goes to
 * the trash, and each note it updated gets its old text back through `kb revert`, the newest first.
 * A new note goes to the trash only while its file holds the exact bytes that the recovery wrote.
 * So a note that it created and then updated gets the text of the create back first, then goes to
 * the trash. A note that somebody changed since stays, and the undo names it. So does a revert
 * that would lose a later change. A write whose note never landed (the command stopped between
 * the entry and the write) needs nothing. Each step is marked when it is done, so a second run
 * does only what is left. Runs under the lock of the lists.
 */
export function undoRecovery(store: Store, session: string): Undo {
  return withLedgerLock(store, () => undoUnlocked(store, session));
}

function undoUnlocked(store: Store, session: string): Undo {
  const ledger = readLedger(store, session);
  if (!ledger || (ledger.entries.length === 0 && !ledger.verdicts?.length)) {
    const days = store.config().trashDays;
    throw new KbError(`no recovery of session ${session} is on record on this machine. Either no recovery of it wrote a note or gave a verdict, or its list went after ${days} days (trashDays). Nothing changed.`);
  }
  const result: Undo = { session, unjudged: [], trashed: [], reverted: [], before: [], refused: [] };
  const created = new Set(ledger.entries.filter((e) => e.change === "created").map((e) => e.id));
  const save = () => writeAtomic(sessionFile(store, LEDGERS, session), `${JSON.stringify(ledger, null, 2)}\n`);
  for (const given of ledger.verdicts ?? []) {
    if (given.done) continue;
    const { id: note, verdict, run: recovery, scope } = given;
    // A log that fails keeps the entry, so a second run tries it again.
    if (!recordVerdicts(store, [{ ev: "unverdict", note, verdict, session, scope, recovery }], new Date(given.ended))) {
      result.refused.push({ id: note, why: `kb could not write its log, so the verdict on ${note} stays` });
      continue;
    }
    given.done = true;
    result.unjudged.push(note);
    save();
  }
  for (const entry of [...ledger.entries].reverse()) {
    if (entry.done) {
      if (!result.before.includes(entry.id)) result.before.push(entry.id);
      continue;
    }
    const note = store.find(entry.id);
    try {
      if (entry.change === "created") {
        // The check and the move hold the store's lock, so no other kb command writes the note between them.
        const trashed = underLock(store, `trash ${entry.id}`, () => {
          const now = store.find(entry.id);
          // A note that is in the trash already, that the user deleted, or that never landed needs nothing.
          if (!now || now.trashed) return false;
          if (!entry.sha256) throw new KbError(`the recovery kept no receipt of ${entry.id}, so kb keeps it. \`kb trash ${entry.id}\` trashes it.`);
          let bytes: Buffer;
          try {
            bytes = readFileSync(now.path);
          } catch {
            throw new KbError(`kb could not read ${entry.id}, so it keeps it.`);
          }
          if (sha256(bytes) !== entry.sha256) throw new KbError(keptNew(entry.id));
          moveNotes(store, [entry.id], true);
          return true;
        });
        (trashed ? result.trashed : result.before).push(entry.id);
      } else if ((!note || note.trashed) && created.has(entry.id)) {
        // The recovery made this note, and it is gone or in the trash: its update needs nothing.
        result.before.push(entry.id);
      } else {
        if (!entry.op) throw new KbError("the recovery kept no old text of it");
        // `kb revert`, as the command runs it: it refuses when the note changed after the recovery
        // wrote it, and says "done" when the file holds the old bytes, as when the write never landed.
        const { done } = revertChange(store, entry.id, entry.op, `kb: revert ${entry.id}, which a recovery of ${session} updated`);
        (done ? result.before : result.reverted).push(entry.id);
      }
      entry.done = true;
    } catch (error) {
      if (!(error instanceof KbError)) throw error;
      result.refused.push({ id: entry.id, why: error.message });
    }
    save();
  }
  if ([...ledger.entries, ...(ledger.verdicts ?? [])].every((e) => e.done)) ledger.undone ??= nowIso();
  save();
  return result;
}

// --- The mark that a session is saved ---

/**
 * Record that a session saved its knowledge: `kb saved`, and the end of an automatic recovery.
 * `by` is the session that asks. `read` is the end of the session that a recovery read. Returns
 * true when another session recovered it. Refused, with nothing recorded, when the session runs
 * again or ran again after the read: what it said since is in no note.
 */
export function settleSaved(store: Store, session: string, by: string | undefined, read?: string): boolean {
  // A recovery takes the mark that it read in one step, so a resume or a new end cannot come
  // between the check and the record (takeMark). Any other save reads the mark.
  const taken = read !== undefined && store.exists() ? takeMark(store, session, read) : undefined;
  if (taken && "newer" in taken) {
    throw new KbError(`session ${session} ran again and ended at ${taken.newer.ended}, after this recovery read it. Nothing was recorded. Recover it again: /kb:recover reads what it said since.`);
  }
  // A session that ended with no checkpoint, and that another session now saves, is recovered. A
  // session that was resumed and saves itself is saved, as any session is.
  const mark = taken !== undefined ? (taken?.mark ?? null) : store.exists() ? unsavedSession(store, session) : null;
  // The session was resumed while another session recovered it. What it learns from now on is
  // not in the notes of that recovery, so only the session itself can say that it is saved.
  if (mark === null && (read !== undefined || (by !== undefined && by !== session)) && store.exists() && isLive(store, session)) {
    throw new KbError(`session ${session} runs again: the user resumed it. Nothing was recorded. It gets a new record when it ends. Recover it again then.`);
  }
  // It was resumed, and it ended again in that time. The record is now of a longer session than
  // the one that the recovery read, so it stays for a second recovery.
  if (mark !== null && read !== undefined && !sameTime(mark.ended, read)) {
    throw new KbError(`session ${session} ran again and ended at ${mark.ended}, after this recovery read it. Nothing was recorded. Recover it again: /kb:recover reads what it said since.`);
  }
  const recovered = mark !== null && by !== session;
  try {
    if (store.exists()) markSaved(store, session, { keepMark: taken != null });
  } catch (error) {
    // Not recorded: the taken mark goes back, so the session still waits.
    if (taken) putBack(store, session, taken.held);
    throw error;
  }
  if (taken) rmSync(taken.held, { force: true });
  // The event has the scope of the old session, so the audit can count the recoveries of a project.
  if (recovered) logEvent(store, { ev: "recover", session, by, notes: mark.notes ?? [], ...(mark.reason ? { reason: mark.reason } : {}), ...(mark.scope !== undefined ? { scope: mark.scope ?? "global" } : {}) });
  else logEvent(store, { ev: "checkpoint", session });
  return recovered;
}

// --- The claim of an automatic run ---

/** A session whose automatic recovery failed this often is not tried again by itself. */
export const MAX_ATTEMPTS = 2;
/**
 * A claim older than this is stale, and a later runner may take it over. It is far above any real
 * run: a runner ends its helper after 10 minutes (RUN_MS), and a helper whose runner died ends at
 * its turn limit. A measured run took 26 seconds and 12 turns. A machine that sleeps longer, or a
 * runner that died, can leave a helper that runs on after the takeover: the fence of its writes
 * (runFence) keeps it from writing then.
 */
export const CLAIM_MS = 60 * 60_000;

/**
 * The claim that one runner starts the helper of a session. The runner makes it with an exclusive
 * create before the spawn, and removes it when the helper ended. No process is looked up by it:
 * only its age makes it stale. The token is new for each claim, and the helper writes only while
 * the claim holds it and the end of the mark that the runner read (runFence).
 */
export interface Claim {
  session: string;
  created: string;
  token: string;
  ended: string;
}

/**
 * The automatic attempts of one mark of a session, and the last error. A session that runs again
 * gets a new mark with a new end, and its attempts start again. Kept until the session is saved or forgotten.
 */
export interface Attempts {
  attempts: number;
  /** The end of the session in the mark that the attempts read. */
  ended: string;
  /** Why the last attempt failed. With no error, the last attempt did not finish. */
  error?: string;
}

type MarkKey = Pick<UnsavedSession, "session" | "ended">;
const claimPath = (store: Store, session: string) => sessionFile(store, CLAIMS, session);
export const readClaim = (store: Store, session: string) => readFile<Claim>(claimPath(store, session));
/** The attempts of this mark: none when the record is of an earlier mark of the session. */
export function readAttempts(store: Store, mark: MarkKey): Attempts | null {
  const attempts = readFile<Attempts>(sessionFile(store, ATTEMPTS, mark.session));
  return attempts && typeof attempts.ended === "string" && sameTime(attempts.ended, mark.ended) ? attempts : null;
}
export const writeAttempts = (store: Store, mark: MarkKey, attempts: Omit<Attempts, "ended">) => writeAtomic(sessionFile(store, ATTEMPTS, mark.session), `${JSON.stringify({ ...attempts, ended: mark.ended } satisfies Attempts)}\n`);

/**
 * A runner holds the claim of this session now: the claim is younger than CLAIM_MS. A claim that
 * cannot be read yet (its create and its write are two steps) is as old as its file. A time that
 * is far ahead of the clock is stale too, so a clock that went back keeps no claim for ever.
 */
export function inProgress(store: Store, session: string, now = Date.now()): boolean {
  const path = claimPath(store, session);
  let created = Date.parse(readFile<Claim>(path)?.created ?? "");
  if (Number.isNaN(created)) {
    try {
      created = statSync(path).mtimeMs;
    } catch {
      return false;
    }
  }
  return Math.abs(now - created) < CLAIM_MS;
}

/**
 * Take the claim of a session with an exclusive create, before its helper starts. Returns its new
 * token, or null when a runner holds it now. A stale claim is taken over under the lock of the
 * recovery lists, which each write of a run holds from its fence to its end: the old helper's
 * write is then done, and its next one is refused. Only the runner calls this, under its lock.
 */
export function takeClaim(store: Store, mark: MarkKey, now = Date.now()): string | null {
  const { session, ended } = mark;
  const path = claimPath(store, session);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomBytes(16).toString("hex");
  const create = () => {
    try {
      writeFileSync(path, `${JSON.stringify({ session, created: isoTime(now), token, ended } satisfies Claim)}\n`, { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return false;
    }
  };
  if (create()) return token;
  if (inProgress(store, session, now)) return null;
  return withLedgerLock(store, () => {
    if (inProgress(store, session, now)) return null;
    rmSync(path, { force: true });
    return create() ? token : null;
  });
}

/** Drop the claim, if it still holds this token: a runner whose claim was taken over leaves the new one. */
export function dropClaim(store: Store, session: string, token: string): void {
  try {
    withLedgerLock(store, () => {
      if (readClaim(store, session)?.token === token) rmSync(claimPath(store, session), { force: true });
    });
  } catch (error) {
    // A lock that stays busy leaves the claim, which goes stale after CLAIM_MS.
    if (!(error instanceof KbError)) throw error;
  }
}

/**
 * The fence of a write in an automatic run. The write goes on only while the claim of the session
 * still holds the token of this run's runner and the end that the runner read, and the mark of the
 * session still has that end. A run that lacks one of its variables, a helper whose claim was taken
 * over, or one whose session ran again after it read the conversation, writes nothing. Returns
 * that end: each write of the run is verified then, so old text never gets the time of a later
 * mark. The caller holds the lock of the recovery lists to the end of the write, so a takeover
 * never comes between the fence and the write.
 */
export function runFence(store: Store, mark: UnsavedSession | null): string {
  const run = process.env[RECOVER_ENV];
  const session = process.env[RECOVER_SESSION_ENV];
  const token = process.env[RECOVER_TOKEN_ENV];
  const ended = process.env[RECOVER_ENDED_ENV];
  if (!run || !session || !token || !ended) throw new KbError("an automatic recovery writes only with the run, the session, the claim token and the end time that its runner gives, and this run lacks one, so it writes nothing.");
  const claim = readClaim(store, session);
  if (claim?.token !== token || typeof claim.ended !== "string" || !sameTime(claim.ended, ended)) throw new KbError(`another runner took over the recovery of the session ${session}, so this run writes nothing.`);
  if (!mark || !sameTime(mark.ended, ended)) throw new KbError(`the mark of the session ${session} changed after this run read it (the session ran again, or a save took it), so this run writes nothing.`);
  return ended;
}

/**
 * The fields of a note that say when or how it was checked. Only kb sets them, so a write of an
 * automatic run drops them from its input: its time is the end of the session (runFence).
 */
export const CHECK_FIELDS = ["created", "last_verified", "verified_at_commit", "anchor_hashes", "confidence", "trashed_at", "conflict_of", "deleted_with_edit", "unconfirmed", "unconfirmed_by"] as const;

/** Failed too often: kb does not try it again by itself. /kb:recover still can. */
export const givenUp = (store: Store, mark: MarkKey, now = Date.now()) => (readAttempts(store, mark)?.attempts ?? 0) >= MAX_ATTEMPTS && !inProgress(store, mark.session, now);

/** The sessions whose automatic recovery failed too often, with the last error of each. */
export function givenUpSessions(store: Store, unsaved: UnsavedSession[]): { session: UnsavedSession; error: string }[] {
  return unsaved.flatMap((session) => (givenUp(store, session) ? [{ session, error: readAttempts(store, session)?.error ?? "the run stopped before it finished" }] : []));
}

// --- The count of the day ---

/** The day in local time, as the daily limit counts it. */
export function localDay(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/**
 * A clock that goes back by up to this many days still counts the runs of the days it left, so it
 * opens no new room. A day further ahead is a clock that was wrong, and it does not count.
 */
const BACK_DAYS = 2;

/** The day `days` after the day of `now`, in local time. */
const dayAfter = (now: Date, days: number) => localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 12));

/** The runs per local day. */
function runsPerDay(store: Store): Record<string, number> {
  const count = readFile<{ days?: Record<string, unknown> }>(store.statePath(COUNT));
  const days: Record<string, number> = {};
  for (const [day, runs] of Object.entries(count?.days ?? {})) if (Number.isInteger(runs)) days[day] = runs as number;
  return days;
}

/**
 * How many automatic runs started today on this machine, with the runs of the next BACK_DAYS
 * days: a clock that went back must not give the day its room again.
 */
export function startedToday(store: Store, now = new Date()): number {
  const from = localDay(now);
  const to = dayAfter(now, BACK_DAYS);
  return Object.entries(runsPerDay(store)).reduce((sum, [day, runs]) => (day >= from && day <= to ? sum + runs : sum), 0);
}

/**
 * Take one run of the daily limit (recoverPerDay), or say that the day has no room. The caller reads
 * the clock once, right before the spawn, and the check and the count both use that time: a run
 * that starts after midnight counts on the new day. Only the runner calls this, under its lock.
 */
export function reserveRun(store: Store, at: Date): boolean {
  if (startedToday(store, at) >= store.config().recoverPerDay) return false;
  countRun(store, at);
  return true;
}

/** Count one more run on the day of `now`. It keeps the days that still count. */
function countRun(store: Store, now: Date): void {
  const today = localDay(now);
  const [from, to] = [dayAfter(now, -BACK_DAYS), dayAfter(now, BACK_DAYS)];
  const days = Object.fromEntries(Object.entries(runsPerDay(store)).filter(([day]) => day >= from && day <= to));
  days[today] = (days[today] ?? 0) + 1;
  writeAtomic(store.statePath(COUNT), `${JSON.stringify({ days })}\n`);
}

// --- The rules that a recovery found ---

export interface FoundRules {
  session: string;
  ended: string;
  cwd: string;
  scope: string | null;
  /** A checkout of the repo to pass to `kb instructions --repo`, or null. */
  dir: string | null;
  rules: string[];
}

export function saveRules(store: Store, found: FoundRules): void {
  writeAtomic(sessionFile(store, RULES, found.session), `${JSON.stringify(found, null, 2)}\n`, 0o600);
}

/** The rules that wait for the user's yes, the oldest session first. */
export function waitingRules(store: Store): FoundRules[] {
  let names: string[];
  try {
    names = readdirSync(store.statePath(RULES));
  } catch {
    return [];
  }
  return names
    .flatMap((name) => {
      const found = readFile<FoundRules>(store.statePath(`${RULES}/${name}`));
      return found && Array.isArray(found.rules) && found.rules.length > 0 ? [found] : [];
    })
    .sort((a, b) => a.ended.localeCompare(b.ended));
}

/** The user answered for the rules of a session. Says if there were any. */
export function dropRules(store: Store, session: string): boolean {
  const path = sessionFile(store, RULES, session);
  try {
    statSync(path);
  } catch {
    return false;
  }
  rmSync(path, { force: true });
  return true;
}

// --- Where the notes of a session go ---

/** "global" and each scope that has a note, active or in the trash. */
export function knownScopes(store: Store): string[] {
  const scopes = new Set([...store.notes(), ...store.notes({ trashed: true })].map((n) => n.scope));
  scopes.delete("global");
  return ["global", ...[...scopes].sort()];
}

export interface Place {
  /** The repo id, "global" for a session outside any repo, or null when nobody knows it. */
  scope: string | null;
  /** The directory the session ran in is still there. */
  exists: boolean;
  /**
   * A checkout to pass as --repo: that directory, the root around it, the main checkout of its
   * repo, or the checkout of the same repo that kb saw last. Null when none is on disk. The
   * worktree of a finished run is often deleted, and the main checkout stays.
   */
  dir: string | null;
  /**
   * False when no note can be written: the scope is not known, or the repo has no note yet and no
   * checkout, so `kb add` cannot start its notes.
   */
  recoverable: boolean;
}

/**
 * Where the notes of an unsaved session go, for the session or run that recovers it. A mark of an
 * older kb has no scope, and this asks git for it: only the runner and `kb` call this, never a
 * session start.
 */
export function placeOf(store: Store, session: UnsavedSession, known: Set<string> = new Set(knownScopes(store))): Place {
  const own = [session.cwd, session.root].find(isDir) ?? null;
  // A mark of an older kb has no scope. The directory still says it, while it is there.
  const scope = session.scope !== undefined ? (session.scope ?? "global") : own ? (resolveRepo(own, store, { record: false }).scope ?? "global") : null;
  const dir = own ?? (isDir(session.main) ? session.main : scope && scope !== "global" ? (repoRoot(store, scope) ?? null) : null);
  return { scope, exists: isDir(session.cwd), dir, recoverable: canWrite(store, session, known) };
}

/**
 * A note can be written for this session (`Place.recoverable`), with no git call. A directory of
 * the session on disk is enough: whatever repo it is in, `kb add` can start its notes there.
 */
function canWrite(store: Store, session: UnsavedSession, known: Set<string>): boolean {
  const own = [session.cwd, session.root].some(isDir);
  if (session.scope === undefined) return own;
  const scope = session.scope ?? "global";
  return scope === "global" || own || isDir(session.main) || repoRoot(store, scope) !== undefined || known.has(scope);
}

/** The mark says the session is worth a recovery, also a mark of an older kb with a size and no `logged`. */
export const worthIt = (mark: UnsavedSession): boolean => mark.logged === true || (mark.size !== undefined && worthSize(mark.size));

/** The sessions that a session start may still recover: not the live one, maybe worth it, and not given up. */
export function candidates(store: Store, marks: UnsavedSession[], session: string | undefined, now = Date.now()): UnsavedSession[] {
  return marks.filter((mark) => mark.session !== session && (worthIt(mark) || !mark.size) && !givenUp(store, mark, now));
}

/** The sessions that no note can be written for (`placeOf`), with no git call. A session start does not try them; `kb status` lists them. */
export function unrecoverable(store: Store, sessions: UnsavedSession[]): UnsavedSession[] {
  let known: Set<string> | undefined;
  return sessions.filter((session) => !canWrite(store, session, (known ??= new Set(knownScopes(store)))));
}
