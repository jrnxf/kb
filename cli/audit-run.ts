// `kb audit`, the page's Audit button and the weekly run of a session start (hooks/audit-auto.ts)
// start one headless agent that runs the audit skill in the repo, or outside any repo for the
// global notes. The agent saves its proposal with `kb audit propose`, as it does in a session.
// The user picks in the page, or the weekly run applies the picks that one undo takes back. This
// file starts that agent and says where its run stands.

import type { Subprocess } from "bun";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAudit } from "./audit.ts";
import { KbError } from "./note.ts";
import { type Store, withLock, writeAtomic } from "./store.ts";
import { NO_SYNC_ENV } from "./sync.ts";
import { AUDIT_TMP, GATE, lives, openGate, sweepFolders, trackFolder } from "./temp.ts";
import type { AuditRunState } from "./wire.ts";
import { nowIso } from "./write.ts";

/** Set in the agent's environment. There `kb audit` only reports, so an agent never starts another one. */
export const RUN_ENV = "KB_AUDIT_RUN";
/** A command to run in place of `claude`, for tests. It gets the arguments `claude` would get. */
export const AGENT_ENV = "KB_AUDIT_AGENT";
/** Set in the environment of the weekly run: its token, which `kb audit propose` saves with the proposal (proposeAudit). */
export const TOKEN_ENV = "KB_AUDIT_TOKEN";
/** Set beside TOKEN_ENV: the audit of the scope when the run started (auditBase). The proposal waits when it changed. */
export const BASE_ENV = "KB_AUDIT_BASE";
/** The state file where the weekly runner keeps the revision of each note when its agent starts, with the run's token. */
export const READ_FILE = "audit-auto-read.json";

/** The time limit of a run. The weekly runner ends its agent then, and the shell of a run that a person starts does too. A measured run took a few minutes. */
export const RUN_MS = 15 * 60_000;
/** The code that the shell of a run writes to its exit file when its time limit ended the agent. It is the code of GNU `timeout`. */
export const LIMIT_CODE = 124;

/** A time limit in words: 15 minutes, 1 minute, 2.5 seconds. */
export function spellLimit(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}`;
  return `${ms / 1000} second${ms === 1000 ? "" : "s"}`;
}

const RUNS = "audit-runs.json";
/** One start at a time in a store, from the read of the run records to their write. */
export const LAUNCH_LOCK = "audit-launch-lock";
const PLUGIN = join(import.meta.dir, "..");
const BASH = "/bin/bash";

interface Run {
  scope: string;
  root: string;
  pid: number;
  started: string;
  log: string;
  /** The agent's exit code is written here when it ends, also after the command that started it is gone. */
  exit: string;
  /** Set for the weekly run of a session start. */
  auto?: true;
  /** The time limit in ms, for a run whose shell ends its agent at the limit (a run that a person starts). */
  limit?: number;
}

export function readJson<T>(store: Store, name: string): Record<string, T> {
  try {
    const raw: unknown = JSON.parse(readFileSync(store.statePath(name), "utf8"));
    return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, T>) : {};
  } catch {
    return {};
  }
}

/**
 * The agent of the run still works: its shell wrote no exit code, and a process of its group lives.
 * The group, not the shell alone: an agent whose shell died goes on. The pid of a dead shell that a
 * new process got leads no group, so it does not count.
 */
const working = (run: Run) => !existsSync(run.exit) && lives(-run.pid);

/** The last lines of the agent's output: what it said when it stopped. */
function tail(path: string, lines = 12): string {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/** The last line of an agent that checked the scope and found nothing to propose. Any other end with no proposal is a failure. */
export const NOTHING = "kb-audit: nothing to propose";
/** The last line of a weekly agent that saved its proposal. Only a run that ends with it, and with code 0, is applied. */
export const PROPOSED = "kb-audit: proposed";

/** What `claude -p --output-format json` says at its end: its last text, what the run cost, and how many turns it took. */
export interface AgentResult {
  text: string;
  error: boolean;
  cost?: number;
  turns?: number;
}

/**
 * The result line of the agent's log. The log holds the JSON answer of `--output-format json` and
 * whatever the agent wrote to stderr, so each line is tried from the end. A run that ended before
 * its answer (a crash, a kill, a stand-in of a test) has none.
 */
export function readResult(path: string): AgentResult | undefined {
  let lines: string[];
  try {
    lines = readFileSync(path, "utf8").trimEnd().split("\n");
  } catch {
    return undefined;
  }
  for (const line of lines.reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const value = JSON.parse(line) as { type?: string; result?: unknown; is_error?: unknown; total_cost_usd?: unknown; num_turns?: unknown; errors?: unknown };
      if (value.type !== "result") continue;
      const errors = Array.isArray(value.errors) ? value.errors.filter((each) => typeof each === "string").join("; ") : "";
      return {
        // A run that reaches --max-turns has no result text, and names the limit in `errors`.
        text: typeof value.result === "string" && value.result ? value.result : errors,
        error: value.is_error === true,
        ...(typeof value.total_cost_usd === "number" ? { cost: value.total_cost_usd } : {}),
        ...(typeof value.num_turns === "number" ? { turns: value.num_turns } : {}),
      };
    } catch {
      // not the answer
    }
  }
  return undefined;
}

/** The last line of a text, with no blank lines after it. */
const lastLine = (text: string) => text.trimEnd().split("\n").at(-1)?.trim() ?? "";

/**
 * The agent ended with code 0 and with `line` as the last line of its answer in its own log. The
 * weekly run passes the code that its own child gave, so no other run's output or exit file counts.
 */
export function endedWith(log: string, line: string, code: number | null): boolean {
  const result = readResult(log);
  return code === 0 && result !== undefined && !result.error && lastLine(result.text) === line;
}

/** What the agent of this log said when it stopped: its answer without the line of a run that found nothing, or the end of its output. */
export function saidIn(log: string, nothing: boolean): string {
  const result = readResult(log);
  return ((nothing ? result!.text.trimEnd().slice(0, -NOTHING.length) : result?.text ?? "").trim() || tail(log));
}

/** Where the last agent run for the scope stands. */
export function runState(store: Store, scope: string): AuditRunState | undefined {
  const run = readJson<Run>(store, RUNS)[scope];
  // An entry that another writer broke reads as no run.
  if (!run || typeof run !== "object" || typeof run.started !== "string" || typeof run.log !== "string" || typeof run.exit !== "string" || typeof run.pid !== "number") return undefined;
  const audit = readAudit(store, scope);
  const base = { scope, started: run.started, log: run.log, ...(run.auto ? { auto: true as const } : {}) };
  if (audit && audit.created >= run.started) return { ...base, status: "proposed", cards: audit.items.length };
  let code: number | undefined;
  try {
    code = Number(readFileSync(run.exit, "utf8").trim());
  } catch {
    if (lives(-run.pid)) return { ...base, status: "running" };
  }
  // The shell wrote the limit's code: it ended the agent, which said nothing about why. The reason is kb's.
  if (code === LIMIT_CODE && run.limit !== undefined) {
    return { ...base, status: "failed", reason: `the run was stopped after ${spellLimit(run.limit)}`, said: tail(run.log) };
  }
  // An agent that ends with no proposal found nothing to change only when it says so in its last
  // line. A run that was denied its tools also ends with code 0, so the code alone says nothing.
  const result = readResult(run.log);
  const nothing = code === 0 && result !== undefined && !result.error && lastLine(result.text) === NOTHING;
  // The line of a run that found nothing is for kb: the user reads what came before it.
  return { ...base, status: nothing ? "nothing" : "failed", said: saidIn(run.log, nothing) };
}

/** The headless prompt: the audit skill, with what changes when nobody is in the session. `auto` is the weekly run of a session start. */
export function auditPrompt(dir: string, auto = false): string {
  const skill = readFileSync(join(PLUGIN, "skills", "audit", "SKILL.md"), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
  const file = join(dir, "proposal.json");
  const head = auto
    ? [
        "You run headless: a kb session start started you for the weekly audit, and no user is in this session. Never ask a question, and never start kb serve.",
        `You have no scratchpad directory. Write the proposal to \`${file}\` with the Write tool, and pass that path to \`kb audit propose --file\`. You may write in \`${dir}\` and nowhere else.`,
        "Do steps 1 to 3 only. Skip step 4 and the page: kb applies each rewrite and keep of your proposal by itself, and one `kb audit undo` takes them all back. A trash, a merge and a promote wait for the user on the audit page.",
        "No user sees a rewrite before kb applies it, so propose a rewrite only when you checked it against the code or a source. When you cannot tell, propose keep.",
        "Propose trash for an expired note only when its fact is gone or its work is done. When it still holds, propose keep with `checked`, which resets its clock, so the user gets no card for it.",
        "A new trigger needs step 4, which waits for the user. So for a `not-needed`, `loud-trigger` or `unused-line` note that needs a new trigger, propose keep without `checked`: the reason then stays for an audit that the user starts.",
      ]
    : [
        "You run headless: `kb audit` started you, and no user is in this session. Never ask a question, and never start kb serve.",
        `You have no scratchpad directory. Write each JSON file in \`${dir}\` with the Write tool, the proposal as \`${file}\`, and pass its whole path to kb. You may write there and nowhere else.`,
        "First run `kb audit status`. If it lists notes sent back for a rewrite, rewrite each one as step 4 below says.",
        "Then do steps 1 to 3.",
      ];
  return [
    ...head,
    `When there is nothing to propose, stop without \`kb audit propose\`, and end your answer with this line: ${NOTHING}`,
    auto ? `When \`kb audit propose\` has saved the cards, stop. Give no report, and end your answer with this line: ${PROPOSED}` : "When `kb audit propose` has saved the cards, stop. Give no report.",
    "",
    skill.trim(),
  ].join("\n");
}

/**
 * The kb commands the audit skill runs. The skill names them in its `allowed-tools` line, so there
 * is one list: the session of /kb:audit and the headless agent both get exactly these.
 */
export function skillTools(): string[] {
  const skill = readFileSync(join(PLUGIN, "skills", "audit", "SKILL.md"), "utf8");
  const line = /^allowed-tools: (.*)$/m.exec(skill);
  if (!line) throw new KbError("skills/audit/SKILL.md has no allowed-tools line");
  return line[1]!.split(", ");
}

/**
 * What the headless agent may do with no question: the kb commands of the audit skill, and reading
 * the code. No kb delete, restore, serve, sync or empty-trash. It writes only in its own run folder
 * (agentArgs): it can change no file of the repo.
 */
export const agentTools = (): string[] => [...skillTools(), "Read", "Grep", "Glob"];

/**
 * The weekly agent writes no note: kb applies its proposal as one Apply, with one receipt. So it
 * has no \`kb add\`, and kb refuses every other write in its run (checkWeeklyCommand).
 */
export const weeklyTools = (): string[] => agentTools().filter((tool) => !tool.startsWith("Bash(kb add"));

/** The commands that only read the store. The weekly agent runs these, and \`kb audit status\` and \`kb audit propose\`. */
const READS = ["stale", "budget", "show", "list", "search", "instructions", "log", "status", "help", "--help", "-h", "version", "--version"];

/** In the weekly run, \`kb audit propose\` is the agent's only write: kb refuses every other command that writes. */
export function checkWeeklyCommand(command: string | undefined, positional: string[]): void {
  if (!process.env[TOKEN_ENV]) return;
  if (command !== undefined && READS.includes(command)) return;
  if (command === "audit" && (positional[0] === undefined || positional[0] === "status" || positional[0] === "propose")) return;
  const what = command === undefined ? "kb with no command" : `kb ${[command, ...(command === "audit" ? positional.slice(0, 1) : [])].join(" ")}`;
  throw new KbError(`${what} is not open to the weekly audit. Its agent reads the notes, and \`kb audit propose\` is its only write.`);
}

/**
 * Read, Grep and Glob reach the working directories only: the repo or the run folder. The agent
 * reads the notes and the instruction files through kb.
 */
export const AGENT_SETTINGS = { permissions: { blockReadsOutsideWorkingDirectories: true } };

/** The agent ends by itself after this many turns, also when nothing waits for it. */
export const MAX_TURNS = 60;

/**
 * The arguments of `claude`: print mode with only what the skill needs. `dir` is the run folder,
 * the one place where the agent may write.
 * - `--setting-sources ""` loads no settings file. The user's allow rules and `defaultMode`
 *   (often bypassPermissions) would widen the limit, and a repo's own hooks can hang a headless run.
 *   `--settings` still applies. `--strict-mcp-config` loads no MCP server.
 * - `--tools` gives the tools the skill needs. `--permission-mode dontAsk` denies every call that no
 *   `--allowedTools` rule allows, with no prompt.
 * - A headless run has no scratchpad directory, so `--add-dir` makes the run folder a working
 *   directory, and `Edit(/<dir>/**)` (which also covers Write) lets it write there. Without
 *   them, Claude Code 2.1.322 denied each write of the proposal, and the run ended with code 0.
 * - `--output-format json` ends the output with the answer, its cost and its turns (readResult).
 * - `--no-session-persistence` keeps no transcript of the run, and `--max-turns` ends it by itself.
 */
export function agentArgs(prompt: string, model: string, dir: string, auto = false): string[] {
  return [
    "-p",
    prompt,
    "--model",
    model,
    "--max-turns",
    String(MAX_TURNS),
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify(AGENT_SETTINGS),
    "--strict-mcp-config",
    "--no-session-persistence",
    "--tools",
    "Bash,Read,Grep,Glob,Write",
    "--add-dir",
    dir,
    "--permission-mode",
    "dontAsk",
    "--output-format",
    "json",
    "--allowedTools",
    ...(auto ? weeklyTools() : agentTools()),
    `Read(/${dir}/**)`,
    `Edit(/${dir}/**)`,
  ];
}

/** The agent command: `claude`, or the stand-in of a test, with the arguments of agentArgs. */
function agentCommand(prompt: string, model: string, dir: string, auto: boolean): string[] {
  const args = agentArgs(prompt, model, dir, auto);
  const fake = process.env[AGENT_ENV];
  if (fake) return [fake, ...args];
  const claude = Bun.which("claude");
  if (!claude) throw new KbError("kb audit starts the audit with the claude CLI, and it is not on PATH. Run /kb:audit in a Claude Code session instead.");
  return [claude, ...args];
}

/**
 * The shell of a run with a time limit. The agent runs in the background, and a timer of the same
 * shell waits beside it. When the timer ends first, it writes the limit's code, removes the run
 * folder and ends the whole group, itself last. When the agent ends first, the shell ends the timer
 * and goes on as the shell of a run with no limit does.
 *
 * The timer waits on short ticks, and a TERM ends the wait at once. After each tick it stops when
 * its trap set the flag or when the agent is gone, and it checks the agent again before the limit
 * path, so an agent that ended in the last tick keeps its own exit code. A TERM to the group at the
 * start of a run can miss the timer or leave its sleep with no parent (seen in about 1 of 40 runs on
 * Linux). A timer that waited in one long sleep then kept the group, and so the run, alive until the
 * limit.
 */
const LIMITED = [
  GATE,
  '"$@" </dev/null & agent=$!',
  '( stop=; trap \'stop=1\' TERM; n="$KB_AUDIT_TICKS"; while [ -z "$stop" ] && [ "$n" -gt 0 ] && kill -0 "$agent" 2>/dev/null; do sleep "$KB_AUDIT_TICK" & nap=$!; wait "$nap"; n=$((n - 1)); done; kill "$nap" 2>/dev/null; [ -n "$stop" ] || [ "$n" -gt 0 ] && exit 0; kill -0 "$agent" 2>/dev/null || exit 0; echo "$KB_AUDIT_LIMIT_CODE" > "$KB_AUDIT_EXIT"; rm -rf "$KB_AUDIT_TMP"; kill -s KILL -- "-$$" ) & timer=$!',
  'wait "$agent"; code=$?',
  'kill "$timer" 2>/dev/null; wait "$timer" 2>/dev/null',
  'rm -rf "$KB_AUDIT_TMP"; echo $code > "$KB_AUDIT_EXIT"; exit $code',
].join("\n");

/** The timer's tick and the number of ticks for a limit: 1 s, or 0.1 s for a limit of 5 s or less (tests). */
function ticks(limitMs: number): { KB_AUDIT_TICK: string; KB_AUDIT_TICKS: string } {
  const tickMs = limitMs <= 5000 ? 100 : 1000;
  return { KB_AUDIT_TICK: String(tickMs / 1000), KB_AUDIT_TICKS: String(Math.ceil(limitMs / tickMs)) };
}

/** The shell of one run. It leads the process group of the run, and its stdin is the gate. */
export type Agent = Subprocess<"pipe", number, number>;

/** A model name, or a full model id such as a Bedrock or Vertex ARN. It must not read as a flag. */
const MODEL = /^[A-Za-z0-9][\w.:/[\]-]*$/;

/** The model of the audit agent. A wrong value is a mistake to say, never a model to run in its place. */
export function auditModel(store: Store): string {
  const model = store.config().auditModel;
  if (!MODEL.test(model)) throw new KbError(`auditModel in kb.config.json is ${JSON.stringify(model)}, which is not a model name. Use a name such as opus or sonnet, or a full model id.`);
  return model;
}

/** What a user reads when an audit starts: it is a headless Claude session, and it costs like one. */
export function costNotice(store: Store): string {
  return `It runs a headless Claude session on ${auditModel(store)}, which counts against your Claude plan or API bill like any session. Set auditModel in kb.config.json to change the model.`;
}

/** The weekly run of a session start: its token, which `kb audit propose` saves with the proposal, and what the audit of the scope was when it started. */
export interface AutoRun {
  token: string;
  base: string;
}

/** What a start may change: how long it waits for another start, and when the run's own shell ends the agent. */
export interface StartOptions {
  /** How long to wait while another start holds the lock. 0 tries once. The default is 10 s. */
  waitMs?: number;
  /** The shell ends the agent, with the rest of its group, after this long. A start by hand has RUN_MS. */
  limitMs?: number;
}

/** A start that was told not to wait found the store's launch lock taken. Another start is under way. */
export class BusyError extends KbError {}

/**
 * Start the agent for the scope in its checkout, or return the run that is already going. It runs
 * detached: it keeps going when the command or the server that started it stops. The global audit
 * runs in its run folder, so no repo's scope or hooks reach it. The run has a time limit, and its own
 * shell enforces it, so it holds also when the command or the server that started it is gone.
 */
export function startRun(store: Store, scope: string, root?: string, options: StartOptions = {}): AuditRunState {
  return launch(store, scope, root, undefined, { limitMs: RUN_MS, ...options }).state;
}

/**
 * Start the agent, and return its state and its process. The weekly run (`auto`) waits for the
 * process and ends it at its time limit. The run folder is made here and removed when the agent ends.
 * The shell waits at a gate until the folder record and the run record name its process group, so no
 * agent runs that a later command cannot find. When a record cannot be written, no agent runs.
 * One start at a time holds LAUNCH_LOCK, so no start replaces the record of a run that another one made.
 */
export function launch(store: Store, scope: string, root?: string, auto?: AutoRun, options: StartOptions = {}): { state: AuditRunState; child?: Agent; dir?: string } {
  if (process.env[RUN_ENV]) throw new KbError("an audit agent cannot start another audit");
  store.ensure();
  const waitMs = options.waitMs ?? 10_000;
  const done = withLock(store.statePath(LAUNCH_LOCK), () => launchLocked(store, scope, root, auto, options.limitMs), { waitMs, staleMs: 60_000 });
  if (!done) throw waitMs === 0 ? new BusyError("an audit is already starting") : new KbError("another command is starting an audit. Run this one again.");
  return done;
}

function launchLocked(store: Store, scope: string, root?: string, auto?: AutoRun, limitMs?: number): ReturnType<typeof launch> {
  const now = runState(store, scope);
  const notice = costNotice(store);
  // A run record is replaced only when its agent works no more, also after the agent saved a proposal.
  if (now && (now.status === "running" || working(readJson<Run>(store, RUNS)[scope]!))) return { state: { ...now, notice } };
  // The shell removes the run folder when the agent ends. A run whose processes all ended with no
  // cleanup leaves it, and the sweep removes it. While one process of its group lives, it stays.
  sweepFolders(store);
  if (scope !== "global" && !root) throw new KbError(`kb does not know where ${scope} is checked out`);
  const started = nowIso();
  const stamp = started.replace(/[^0-9]/g, "");
  const safe = scope.replace(/[^a-z0-9.-]/gi, "_");
  // The real path: a rule with a path that a link leads through matches no file.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${AUDIT_TMP}${safe}-`)));
  const cwd = root ?? dir;
  // Two scopes can have one safe name (a_b/c and a/b_c), so a random part keeps each launch to its own log and exit file.
  const log = store.statePath(`audit-${safe}-${stamp}-${randomBytes(4).toString("hex")}.log`);
  const exit = `${log}.exit`;
  let folder: ReturnType<typeof trackFolder> | undefined;
  let child: Agent | undefined;
  try {
    folder = trackFolder(store, dir);
    writeAtomic(log, "");
    rmSync(exit, { force: true });
    const [command, ...args] = agentCommand(auditPrompt(dir, auto !== undefined), auditModel(store), dir, auto !== undefined);
    const out = openSync(log, "a");
    // The shell writes the exit code when the agent ends, so a later `kb audit` can tell a failure
    // from an agent that found nothing to change. It also ends with that code, for a runner that waits for it.
    // A run with a limit (limitMs) has a timer in the shell, so the limit holds when its starter is gone.
    const script = limitMs === undefined ? `${GATE}; "$@" </dev/null; code=$?; rm -rf "$KB_AUDIT_TMP"; echo $code > "$KB_AUDIT_EXIT"; exit $code` : LIMITED;
    // Bun.spawn, not node:child_process: node can lose the word of the gate when the command exits at once.
    child = Bun.spawn(["/bin/sh", "-c", script, "sh", command!, ...args], {
      cwd,
      detached: true,
      stdin: "pipe",
      stdout: out,
      stderr: out,
      // The Bash tool loads the functions and aliases of the user's shell, and a zsh function named
      // `kb` wins over PATH. Bash reads no zsh file, so the `kb` of this plugin runs.
      env: {
        ...process.env,
        // The agent's kb writes to the store of this run, whatever store the caller found by default.
        KB_HOME: store.home,
        [RUN_ENV]: scope,
        [NO_SYNC_ENV]: "1",
        KB_AUDIT_EXIT: exit,
        KB_AUDIT_TMP: dir,
        ...(limitMs === undefined ? {} : { ...ticks(limitMs), KB_AUDIT_LIMIT_CODE: String(LIMIT_CODE) }),
        PATH: `${join(PLUGIN, "bin")}:${process.env.PATH ?? ""}`,
        ...(existsSync(BASH) ? { CLAUDE_CODE_SHELL: BASH } : {}),
        ...(auto ? { [TOKEN_ENV]: auto.token, [BASE_ENV]: auto.base } : {}),
      },
    });
    closeSync(out);
    folder.group(child.pid);
    const runs = readJson<Run>(store, RUNS);
    writeAtomic(store.statePath(RUNS), `${JSON.stringify({ ...runs, [scope]: { scope, root: cwd, pid: child.pid, started, log, exit, ...(auto ? { auto: true } : {}), ...(limitMs === undefined ? {} : { limit: limitMs }) } }, null, 2)}\n`);
    openGate(child.stdin);
  } catch (error) {
    // A closed gate ends the shell before the agent.
    child?.stdin.end();
    rmSync(dir, { recursive: true, force: true });
    folder?.drop();
    throw error;
  }
  if (!auto) child.unref();
  return { state: { scope, started, log, status: "running", notice, ...(auto ? { auto: true as const } : {}) }, child, dir };
}

/** Wait until the run is no longer running. Reading the run state is cheap, so a run that ends is noticed within a quarter of a second. */
export async function waitRun(store: Store, scope: string, every = 250): Promise<AuditRunState> {
  for (;;) {
    const state = runState(store, scope);
    if (!state || state.status !== "running") return state!;
    await Bun.sleep(every);
  }
}
