// The recovery that a session start runs by itself. The SessionStart hook starts this file in a
// detached process and does not wait for it (startRecovery). It saves the knowledge of at most
// PER_START past sessions that ended with no /kb:save, each in one headless Sonnet run that does
// what a /kb:recover subagent does. A person never waits on it, and no session start reads its output.
//
// What it keeps from /kb:recover: the run reads only the masked text that kb-transcript writes
// (what was said, and the failed calls), never the raw transcript. It writes notes only, never an
// instruction file. A rule that the old session stated waits for the user (`kb status`).
// It also judges the notes that loaded in the old session: its answer names those that helped and
// those that were wrong, and the runner records the verdicts (recordRecoveryVerdicts).
// What it adds: each note is unconfirmed, low confidence and verified at the end of the old
// session (`kb add --recovered-from`). Each recovery writes one `did` line with the command that
// takes it back: `kb trash --recovered-from <session>`.
//
// Limits: PER_START sessions per start, recoverPerDay (local.json) per machine and day, and
// MAX_ATTEMPTS failed runs per mark of a session. A failed run never marks a session saved.
//
// One helper per session: the runner takes the claim of the session with an exclusive create
// before the spawn (takeClaim). No process signals a process that it did not start: only the
// runner that started a helper ends it, with its process group, after RUN_MS. The helper also ends
// by itself at MAX_TURNS. A runner that dies leaves its helper to run until that turn limit, and
// its claim blocks a second helper of that session until the claim is stale (CLAIM_MS).
//
// A runner that dies leaves the temp folder of its run too, which holds the masked conversation.
// The folder has its own record with the process group of the helper (cli/temp.ts), and a later
// runner removes it only once that group has ended. The age of a claim says nothing of that.
//
// Each write of a helper is fenced (runFence): the claim must still hold the token of its runner
// and the end that the runner read, and the mark of the session must still have that end. A
// helper whose claim was taken over, after a long sleep of the machine or after its runner died,
// can run on, but it writes nothing. Each write is verified at that end, never at the time of a
// later mark.

import { spawn } from "node:child_process";
import type { Subprocess } from "bun";
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Verdict, logEvent } from "../cli/log.ts";
import { KbError } from "../cli/note.ts";
import { type Place, RECOVER_DIR_ENV, RECOVER_ENDED_ENV, RECOVER_ENV, RECOVER_REPO_ENV, RECOVER_SESSION_ENV, RECOVER_TOKEN_ENV, candidates, dropClaim, givenUp, inProgress, loadedNotes, operationId, placeOf, readAttempts, readClaim, readLedger, recordRecoveryVerdicts, reserveRun, saveRules, settleSaved, startedToday, takeClaim, unrecoverable, writeAttempts } from "../cli/recovery.ts";
import { maskSecrets } from "../cli/secrets.ts";
import { type UnsavedSession, allUnsaved, endedHere } from "../cli/session.ts";
import { Store, dropLock, takeLock } from "../cli/store.ts";
import { NO_SYNC_ENV } from "../cli/sync.ts";
import { GATE, RECOVER_TMP, openGate, sweepFolders, trackFolder } from "../cli/temp.ts";
import { nowIso } from "../cli/write.ts";
import { LOADED_HEAD, conversationOf } from "./recover-file.ts";
import { settle } from "./unsaved-notice.ts";

/** A command to run in place of `claude`, for tests. It gets the arguments `claude` would get. */
export const RECOVER_AGENT_ENV = "KB_RECOVER_AGENT";
/** How many past sessions one session start recovers. */
export const PER_START = 2;
/** The model of the run. The measured run cost $0.17 on it; see the decision note of kb. */
export const RECOVER_MODEL = "sonnet";
/** A run that takes longer is ended by its runner, and counts as a failed attempt. */
const RUN_MS = 10 * 60_000;
/** The helper ends by itself after this many turns, also when its runner died. A measured run took 12. */
export const MAX_TURNS = 40;
/** The time that the measure of unmeasured sessions may take. No person waits on this process. */
const MEASURE_MS = 10_000;
/** One runner per machine: a lock folder (takeLock), which holds its process id. */
const LOCK = "recover-run-lock";
/** What the runner and its runs printed. Cut to its last LOG_KEEP bytes at each start. */
export const LOG = "recover-run.log";
const LOG_KEEP = 64 * 1024;

const PLUGIN = join(import.meta.dir, "..");
const BASH = "/bin/bash";
const SAVE_SKILL = join(PLUGIN, "skills", "save", "SKILL.md");
/** The copy of the save skill in the run's folder: the run reads nothing outside that folder. */
const SAVE_COPY = "save-skill.md";

/** What the run may do with kb: search, read and write notes. */
export const RECOVER_TOOLS = ["Bash(kb search *)", "Bash(kb show *)", "Bash(kb add *)", "Bash(kb help*)"];
/** The answer of the run. `rules` never reach a note. */
const SCHEMA = {
  type: "object",
  properties: {
    report: { type: "string" },
    rules: { type: "array", items: { type: "string" } },
    failed: { type: "string" },
    helped: { type: "array", items: { type: "string" } },
    wrong: { type: "array", items: { type: "string" } },
  },
  required: ["report", "rules", "failed", "helped", "wrong"],
};

/**
 * True when a session start has a reason to start the runner: the daily limit has room, and a past
 * session may be worth a recovery. A cheap read of the marks, with no transcript read.
 */
export function wanted(store: Store, session: string | undefined, now = new Date()): boolean {
  const cap = store.config().recoverPerDay;
  if (cap <= 0 || startedToday(store, now) >= cap) return false;
  const open = candidates(store, allUnsaved(store), session, now.getTime());
  return open.length > unrecoverable(store, open).length;
}

/**
 * Start the runner in its own process group, with no pipe to the hook, and return at once. The
 * hook does not wait for it: Claude Code ends the hook, and the runner goes on.
 */
export function startRecovery(store: Store, cwd: string, by: string | undefined): boolean {
  try {
    const log = openSync(store.statePath(LOG), "a");
    const child = spawn(process.execPath, [join(import.meta.dir, "recover-run.ts"), "--cwd", cwd, ...(by ? ["--by", by] : [])], {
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
 * The sessions to recover now, at most `room`: worth a recovery, a place to write to, not running
 * in another attempt and not given up. Those of this checkout come first, then those of other
 * directories, the newest first in each group: a newer session is closer to the code of today.
 */
export function pickSessions(store: Store, marks: UnsavedSession[], { cwd, root = null, by, room, now = Date.now() }: { cwd: string; root?: string | null; by?: string; room: number; now?: number }): { mark: UnsavedSession; place: Place }[] {
  if (room <= 0) return [];
  const here = endedHere(cwd, root);
  const newest = (a: UnsavedSession, b: UnsavedSession) => b.ended.localeCompare(a.ended);
  const open = marks.filter((mark) => mark.session !== by && mark.logged).filter((mark) => {
    return !inProgress(store, mark.session, now) && !givenUp(store, mark, now);
  });
  const ordered = [...open.filter(here).sort(newest), ...open.filter((mark) => !here(mark)).sort(newest)];
  const picked: { mark: UnsavedSession; place: Place }[] = [];
  for (const mark of ordered) {
    if (picked.length >= room) break;
    const place = placeOf(store, mark);
    if (place.recoverable) picked.push({ mark, place });
  }
  return picked;
}

/** The block of step 3 of the recover skill: the prompt of each /kb:recover subagent. */
function skillPrompt(): string {
  const skill = readFileSync(join(PLUGIN, "skills", "recover", "SKILL.md"), "utf8");
  const lines = skill.split("\n").filter((line) => line.startsWith("> "));
  if (lines.length === 0) throw new KbError("skills/recover/SKILL.md has no prompt block");
  return lines.map((line) => line.slice(2)).join("\n");
}

/**
 * The lines of the skill's prompt that speak of what the automatic run does not get
 * (conversationOf with `least`), and what the run reads in their place.
 */
const LEAST_TEXT: [string, string][] = [
  ["The file also holds each tool call that failed: the call, the error, and the next call the agent made.", "The file also holds each tool call that failed: the call and the error."],
  ["An error and the call that then worked can be a gotcha or a how-to.", "An error, and what the agent said after it, can be a gotcha or a how-to."],
  [
    "The file starts with the commits made since the session ended. Read them before you save open work.",
    "The file starts with the number of commits made since the session ended, not what they hold. When there are some, the open work can be done: say so in the note.",
  ],
  [
    "Then it lists the notes that an earlier recovery of this session saved. Never add one of them again: update it when it lacks a fact.",
    "Then it lists the ids of the notes that an earlier recovery of this session saved. Read each one with `kb show <id>`. Never add one of them again: update it when it lacks a fact.",
  ],
];

/** Change each line of LEAST_TEXT. A line that the skill no longer has is an error, so the prompt never speaks of text the run does not get. */
function leastText(prompt: string): string {
  return LEAST_TEXT.reduce((text, [line, instead]) => {
    if (!text.includes(line)) throw new KbError(`skills/recover/SKILL.md no longer says: ${line}`);
    return text.replace(line, instead);
  }, prompt);
}

/**
 * The part of the prompt on the notes that loaded in the session. The run reads at most 10 of
 * them: a measured save took 12 turns, and the run ends at MAX_TURNS.
 */
const VERDICT_PROMPT = [
  "",
  `After the save, judge the notes that the file lists under "${LOADED_HEAD}". The agent of the old session got them.`,
  "Judge from what the conversation shows, not from what you think of the note. Read a note with `kb show <id>` only when its title bears on something in the conversation, and read at most 10.",
  "- helped: the conversation shows that the agent used the note, and what the note says held.",
  "- wrong: the conversation shows that the agent found the note false.",
  "- Anything else gets no verdict. When you are not sure, give no verdict.",
  "A note that you updated in the save still gets its verdict on the text that the old session got.",
];

/** The prompt of one run: the skill's subagent prompt with the values filled in, then what changes with nobody there. */
export function recoverPrompt(mark: UnsavedSession, place: Place, file: string, judge = false): string {
  const scope = place.scope ?? "global";
  // kb takes the checkout from the run's environment (checkRunCommand), so the run names no path outside its folder.
  const repo = "Pass no `--repo`: kb knows the checkout of the old session.";
  const filled = leastText(skillPrompt())
    .replaceAll("<this skill's base directory>/../save/SKILL.md", join(dirname(file), SAVE_COPY))
    .replaceAll("<the --repo sentence>", repo)
    .replaceAll("<date of ended>", mark.ended.slice(0, 10))
    .replaceAll("<file>", file)
    .replaceAll("<cwd>", mark.cwd)
    .replaceAll("<ended>", mark.ended)
    .replaceAll("<session>", mark.session)
    .replaceAll("<scope>", scope);
  return [
    "You run headless: a kb session start started you, and no user is in this session. Never ask a question.",
    `You have no scratchpad directory. Write each note file in \`${dirname(file)}\`: you may write there and nowhere else.`,
    "",
    filled,
    ...(judge ? VERDICT_PROMPT : []),
    "",
    "Give the answer in the structured output:",
    "- `report`: the report above.",
    "- `rules`: each rule that the user stated in the old session, one line each. An empty list when there is none. kb asks the user about them later.",
    "- `failed`: empty, or one line that names the `kb` command that failed and its error. A `neighbors` or `newer` answer is no failure.",
    "- `helped` and `wrong`: the ids of the listed notes with that verdict. Empty lists when no note was listed or none has a verdict.",
  ].join("\n");
}

/**
 * The arguments of `claude` for a run in `dir`, its own folder: the conversation, a copy of the save
 * skill and the note files. `--setting-sources ""` loads no settings file, so no plugin: no kb
 * hook runs in the run, and no allow rule of the user widens what it may do. `--strict-mcp-config`
 * loads no MCP server, `--tools` gives the four tools the save needs, and
 * blockReadsOutsideWorkingDirectories keeps every read in `dir`. In dontAsk mode a call that no
 * rule allows is denied. Read and Edit (which also covers Write) get `dir` only. The run passes
 * kb no path outside `dir`: kb takes the checkout from the environment (checkRunCommand).
 * `--no-session-persistence` keeps no transcript of the run on disk. `--max-turns` ends the run by
 * itself, also when its runner died.
 * Measured on Claude Code 2.1.322: a Read, `cat`, `ls`, `env`, `printenv`, `git log` and a write
 * outside `dir` were all denied, and a read and a write in `dir` worked.
 */
export function recoverArgs(prompt: string, dir: string): string[] {
  const settings = { permissions: { blockReadsOutsideWorkingDirectories: true } };
  return [
    "-p",
    prompt,
    "--model",
    RECOVER_MODEL,
    "--max-turns",
    String(MAX_TURNS),
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify(settings),
    "--strict-mcp-config",
    "--no-session-persistence",
    "--tools",
    "Bash,Read,Edit,Write",
    "--permission-mode",
    "dontAsk",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(SCHEMA),
    "--allowedTools",
    ...RECOVER_TOOLS,
    `Read(/${dir}/**)`,
    `Edit(/${dir}/**)`,
  ];
}

export interface RunAnswer {
  report: string;
  rules: string[];
  failed: string;
  /** The loaded notes that the run judged. An answer without them gives no verdict, and is whole. */
  helped?: unknown;
  wrong?: unknown;
}

/** The verdicts of an answer on the notes that loaded. A note that has both gets none: the run is not sure. */
function verdictsOf(answer: RunAnswer, loaded: { id: string }[]): { id: string; verdict: Verdict }[] {
  const [helped, wrong] = [answer.helped, answer.wrong].map((ids) => new Set<unknown>(Array.isArray(ids) ? ids : []));
  return loaded.flatMap(({ id }) => (helped!.has(id) === wrong!.has(id) ? [] : [{ id, verdict: helped!.has(id) ? ("helped" as const) : ("wrong" as const) }]));
}

/** An answer with each field of SCHEMA, each of its type. */
function isAnswer(value: unknown): value is RunAnswer {
  if (typeof value !== "object" || value === null) return false;
  const { report, rules, failed } = value as Record<string, unknown>;
  return typeof report === "string" && Array.isArray(rules) && rules.every((rule) => typeof rule === "string") && typeof failed === "string";
}

/** The helpers that run now. A runner that is stopped ends them through its own handles. */
const helpers = new Set<Subprocess>();

/** End the helper and each process that it started: they are its process group. */
function endHelper(helper: Subprocess): void {
  try {
    process.kill(-helper.pid, "SIGKILL");
  } catch {
    // it ended already
  }
}

/** One line for the log and for `kb status`: never more than 200 characters, and masked. */
const oneLine = (text: string) => maskSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 200) || "no error text";

/**
 * Run the agent for one session in `dir`. `run` is the id of the run, `mark` and `place` the
 * session it recovers. After `runMs` the runner ends its process group. Returns its
 * answer, or the error of a failed run.
 */
async function runAgent(prompt: string, dir: string, folder: ReturnType<typeof trackFolder>, store: Store, run: string, token: string, mark: UnsavedSession, place: Place, runMs: number): Promise<{ answer: RunAnswer } | { error: string }> {
  const fake = process.env[RECOVER_AGENT_ENV];
  const claude = fake || Bun.which("claude");
  if (!claude) return { error: "the claude CLI is not on PATH" };
  const begin = performance.now();
  let child: Subprocess<"pipe", "pipe", "pipe">;
  try {
    // The shell waits at the gate, then becomes claude with the same process id, in its own group.
    child = Bun.spawn(["/bin/sh", "-c", `${GATE}; exec "$@" </dev/null`, "sh", claude, ...recoverArgs(prompt, dir)], {
      cwd: dir,
      detached: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      // The run variable keeps its own SessionStart and SessionEnd away, should a hook run anyway. Its
      // value is the id of the run, which each list entry of the run keeps. With the session, the
      // folder and the checkout, it holds each `kb` command to the limits of the run (checkRunCommand).
      // No sync: the runner's process is not the place to push or pull.
      // The Bash tool loads the functions and aliases of the user's shell. A zsh function named `kb`
      // that runs another copy of kb wins over PATH, and an older kb writes no undo list. Bash reads
      // no zsh file, so the `kb` of this plugin runs (measured on Claude Code 2.1.322).
      env: { ...process.env, KB_HOME: store.home, [RECOVER_ENV]: run, [RECOVER_SESSION_ENV]: mark.session, [RECOVER_TOKEN_ENV]: token, [RECOVER_ENDED_ENV]: mark.ended, [RECOVER_DIR_ENV]: dir, [RECOVER_REPO_ENV]: place.dir ?? "", [NO_SYNC_ENV]: "1", PATH: `${join(PLUGIN, "bin")}:${process.env.PATH ?? ""}`, ...(existsSync(BASH) ? { CLAUDE_CODE_SHELL: BASH } : {}) },
    });
  } catch (error) {
    return { error: oneLine(`claude did not start: ${error instanceof Error ? error.message : String(error)}`) };
  }
  helpers.add(child);
  try {
    folder.group(child.pid);
    openGate(child.stdin);
  } catch (error) {
    // The group is not on record, so the helper must not run: the gate closes with no line.
    child.stdin.end();
    await child.exited;
    helpers.delete(child);
    return { error: oneLine(`claude did not start: ${error instanceof Error ? error.message : String(error)}`) };
  }
  // Not the timeout of Bun.spawn: it ends the helper alone, and a process that the helper started
  // would go on, hold the output open and keep the folder of the run.
  const limit = setTimeout(() => endHelper(child), runMs);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(limit);
  helpers.delete(child);
  if (child.signalCode) return { error: performance.now() - begin >= runMs ? `the run was stopped after ${runMs / 60_000} minutes` : `the run ended on ${child.signalCode}` };
  let result: { is_error?: boolean; result?: string; subtype?: string; errors?: string[]; structured_output?: unknown } | null = null;
  try {
    result = JSON.parse(out);
  } catch {
    // no JSON: an older claude, or a failure before the run
  }
  // A run that reaches --max-turns has no result text, and names the limit in `errors`.
  if (code !== 0 || !result || result.is_error) return { error: oneLine(result?.result || result?.errors?.join("; ") || err.split("\n").filter(Boolean).at(-1) || out || (code === 0 ? "the run gave no JSON answer" : `claude exited with code ${code}`)) };
  const answer: unknown = result.structured_output;
  if (!answer) return { error: `the run gave no structured answer (${result.subtype ?? "no subtype"}). An older Claude Code has no --json-schema.` };
  // Only a whole answer marks the session saved: an answer with no `failed` says nothing of a failure.
  if (!isAnswer(answer)) return { error: "the run gave an answer with no report, rules or failed field of the right type" };
  return { answer: { ...answer, rules: answer.rules.filter((r) => r.trim()) } };
}

/**
 * Recover one session. Returns how many notes the run wrote and if it saved the session, "taken"
 * when another runner holds its claim, or "full" when the daily limit has no room.
 */
async function recoverOne(store: Store, mark: UnsavedSession, place: Place, by: string | undefined, clock: () => Date, runMs: number): Promise<{ notes: number; saved: boolean; error?: string } | "taken" | "full"> {
  // The claim comes before the spawn, so a runner that dies at any point leaves it to block a second helper.
  let token: string | null;
  try {
    token = takeClaim(store, mark, clock().getTime());
  } catch (error) {
    // The lock of the recovery lists stayed busy: another kb command writes there now.
    if (!(error instanceof KbError)) throw error;
    token = null;
  }
  if (token === null) return "taken";
  try {
    const attempts = (readAttempts(store, mark)?.attempts ?? 0) + 1;
    const run = operationId();
    let dir: string | null = null;
    let folder: ReturnType<typeof trackFolder> | undefined;
    let outcome: { answer: RunAnswer } | { error: string };
    let loaded: { id: string; title: string }[] = [];
    try {
      loaded = loadedNotes(store, mark, place.scope ?? "global");
      const text = conversationOf(store, mark, { least: true, loaded }).text;
      // A new private folder holds the one conversation, so the run can read nothing of another session.
      dir = realpathSync(mkdtempSync(join(tmpdir(), RECOVER_TMP)));
      folder = trackFolder(store, dir);
      const file = join(dir, "conversation.md");
      writeFileSync(file, text, { mode: 0o600 });
      copyFileSync(SAVE_SKILL, join(dir, SAVE_COPY));
      // One read of the clock, right before the spawn, for the check of the daily limit and its count.
      // The limit is read again too, as the user can lower it during a run.
      if (!reserveRun(store, clock())) return "full";
      // Counted before the spawn: a runner that dies leaves an attempt that did not finish.
      writeAttempts(store, mark, { attempts });
      outcome = await runAgent(recoverPrompt(mark, place, file, loaded.length > 0), dir, folder, store, run, token, mark, place, runMs);
    } catch (error) {
      outcome = { error: oneLine(error instanceof Error ? error.message : String(error)) };
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
      folder?.drop();
    }
    // Only what this run wrote: a /kb:recover of the same session may write beside it.
    const wrote = new Set((readLedger(store, mark.session)?.entries ?? []).filter((entry) => entry.run === run).map((entry) => entry.id)).size;
    // How many verdicts the run gave. Only a run that saved the session gives any.
    let judged = 0;
    try {
      // Another runner took the claim over while the helper ran: the session is that runner's now.
      if (readClaim(store, mark.session)?.token !== token) return { notes: wrote, saved: false, error: "another runner took over the claim of the session" };
      const failed = "error" in outcome ? outcome.error : outcome.answer.failed.trim() ? oneLine(outcome.answer.failed) : null;
      if (failed !== null) {
        // The session stays unsaved. After MAX_ATTEMPTS it waits for the user, with this error.
        writeAttempts(store, mark, { attempts, error: failed });
        return { notes: wrote, saved: false, error: failed };
      }
      const { answer } = outcome as { answer: RunAnswer };
      if (answer.rules.length > 0) saveRules(store, { session: mark.session, ended: mark.ended, cwd: mark.cwd, scope: place.scope, dir: place.dir, rules: answer.rules.map(oneLine) });
      try {
        settleSaved(store, mark.session, by, mark.ended);
      } catch (error) {
        // The session runs again, or ran again after the read: its new mark starts its own attempts. Not a failure.
        if (!(error instanceof KbError)) throw error;
        return { notes: wrote, saved: false };
      }
      // After the save, so a session that stays unsaved gets its verdicts from the run that saves it.
      const verdicts = verdictsOf(answer, loaded);
      try {
        judged = recordRecoveryVerdicts(store, mark, run, place.scope ?? "global", verdicts);
      } catch (error) {
        // The session is saved. A verdict is not worth a second run.
        if (!(error instanceof KbError)) throw error;
        console.error(`${nowIso()} ${mark.session}: the verdicts were not recorded: ${error.message}`);
      }
      return { notes: wrote, saved: true };
    } finally {
      logRecovery(store, mark, run, wrote, judged);
    }
  } finally {
    // The helper ended, and the session is settled: the claim goes last, if it is still this runner's.
    dropClaim(store, mark.session, token);
  }
}

/**
 * One line for each recovery that wrote a note or gave a verdict, also for one that failed later:
 * the notes are there, and the command takes them back. A recovery that gave verdicts only is of
 * another kind, so the digest line of a session start does not say that it recovered 0 notes.
 */
function logRecovery(store: Store, mark: UnsavedSession, run: string, notes: number, verdicts: number): void {
  if (notes === 0 && verdicts === 0) return;
  const from = `the session of ${mark.ended.slice(0, 10)} in ${mark.cwd}`;
  const gave = `${verdicts === 1 ? "1 verdict" : `${verdicts} verdicts`} on the notes`;
  logEvent(store, {
    ev: "did",
    kind: notes > 0 ? "recover" : "recover-verdicts",
    session: mark.session,
    op: run,
    ...(notes > 0 ? { notes } : {}),
    what: notes > 0 ? `Recovered ${notes === 1 ? "1 note" : `${notes} notes`} from ${from}.${verdicts > 0 ? ` Gave ${gave} that it got.` : ""}` : `Gave ${gave} that ${from} got.`,
    command: `kb trash --recovered-from ${mark.session}`,
  });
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

/**
 * One pass of the runner: measure, pick, recover. Returns what it did, for the log and the tests.
 * `clock` gives the time at each read, and `runMs` how long one run may take.
 */
export async function runRecovery(store: Store, { cwd, root = null, by, clock = () => new Date(), runMs = RUN_MS }: { cwd: string; root?: string | null; by?: string; clock?: () => Date; runMs?: number }) {
  const done: { session: string; notes: number; saved: boolean; error?: string }[] = [];
  if (process.env[RECOVER_ENV] || !store.exists()) return done;
  // A runner that died leaves its lock, which the next one takes over. The runner stops each of its
  // helpers after runMs, so a live runner never holds the lock longer than its runs.
  const lock = store.statePath(LOCK);
  const token = takeLock(lock, { waitMs: 0, staleMs: RUN_MS * (PER_START + 1) });
  if (token === undefined) return done;
  try {
    trimLog(store);
    sweepFolders(store);
    const room = Math.min(PER_START, store.config().recoverPerDay - startedToday(store, clock()));
    if (room <= 0) return done;
    // A start measures little in its 5 seconds. Here no person waits, so the rest is measured now.
    const start = performance.now();
    const marks = allUnsaved(store).filter((mark) => mark.session !== by);
    // A mark of an older kb with a size and no `logged` gets its log line here, as one with no size does.
    settle(store, marks.filter((mark) => !mark.logged), () => performance.now() - start < MEASURE_MS);
    for (const { mark, place } of pickSessions(store, allUnsaved(store), { cwd, root, by, room, now: clock().getTime() })) {
      const result = await recoverOne(store, mark, place, by, clock, runMs);
      if (result === "full") break;
      if (result === "taken") continue;
      done.push({ session: mark.session, ...result });
      console.log(`${nowIso()} ${mark.session}: ${result.saved ? "saved" : "not saved"}, ${result.notes} notes${result.error ? `, ${result.error}` : ""}`);
    }
    return done;
  } finally {
    dropLock(lock, token);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const cwd = flag("--cwd") ?? process.cwd();
  // A runner that is stopped ends its helpers too. One that is killed cannot: its helper ends at its
  // turn limit, and its claim blocks a second helper of the session until the claim is stale.
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.on(signal, () => {
      for (const helper of helpers) endHelper(helper);
      process.exit(1);
    });
  }
  try {
    const { resolveRepo } = await import("../cli/scope.ts");
    const store = new Store();
    await runRecovery(store, { cwd, root: resolveRepo(cwd, store, { record: false }).root, by: flag("--by") });
  } catch (error) {
    console.error(`${nowIso()} the recovery runner failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(0);
}
