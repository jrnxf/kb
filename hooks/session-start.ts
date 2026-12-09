// Reads the SessionStart JSON on stdin and prints `kb context` for the session's directory (the
// open work of the repo in short form, and the index), the rule for where rules and facts go, at
// most one digest line (hooks/status.ts) and at most one check of old open work. With the other files in hooks/ and the skills, this is the only
// code that knows about Claude Code. After the output it adds one `start` line to the event log:
// which notes this session got, and in what form.

import { forgetSeen } from "../cli/by-path.ts";
import { SAVE_RULE, buildContext, contextFor } from "../cli/context.ts";
import { hookWho, logEvent } from "../cli/log.ts";
import { resolveRepo } from "../cli/scope.ts";
import { checkoutKey, claimedToday, firstToday, recordCompacted, reopenSession, savedAt } from "../cli/session.ts";
import { RUN_ENV } from "../cli/audit-run.ts";
import { RECOVER_ENV } from "../cli/recovery.ts";
import { uncommittedRuleLine } from "../cli/rule-files.ts";
import { cachedStaleCount } from "../cli/stale.ts";
import { Store } from "../cli/store.ts";
import { detached, kickSync } from "../cli/sync.ts";
import { type Window, openWindow, settle } from "../cli/window.ts";
import { MEMORY_RULE, autoMemoryOn } from "./auto-memory.ts";
import { CHECKPOINT_RULE, COMPACTED_RULE } from "./checkpoint-rule.ts";
import { startRecovery, wanted } from "./recover-run.ts";
import { dueScope, startAutoAudit } from "./audit-auto.ts";
import { type Check, agentMadeT3Thread, handOutCheck } from "./open-work-check.ts";
import { digestLine, findItems, lookFor } from "./status.ts";
import { workAfter } from "./transcript.ts";

/** Claude Code shows SessionStart output above 10,000 characters as a file preview. */
const OUTPUT_LIMIT = 9900;
/** The time that Claude Code gives this hook (hooks/hooks.json), in ms. At the end of it the hook is killed and its output is lost. */
const HOOK_MS = 5000;
/** What the hook still needs after it has the window: the items, the output and the log. A window is opened only with more time than this left. */
const AFTER_WINDOW_MS = 1500;
/** The longest that the hook waits for the lock of another start. */
const LOCK_WAIT_MS = 2000;
/** What the hook keeps after it settles the window: the start of the wrapper before bun, the log and the exit. */
const AFTER_SETTLE_MS = 500;
/**
 * The rules for saving. The auto memory rule is there only while auto memory is on: with it off,
 * no system prompt tells the agent to save there. Until the settings are read the rule stays in,
 * because a rule too many costs less than a fact in the wrong store.
 */
let rules = `${SAVE_RULE}\n${MEMORY_RULE}`;
/**
 * False for a headless run, where nobody reads a first reply. Claude Code names the way it was
 * started in this variable: print mode (`claude -p`) is "sdk-cli", and a run of the Agent SDK is
 * "sdk-ts" or "sdk-py". Every name that starts with "sdk" is such a run. No hook input says it.
 */
const attended = () => !process.env.CLAUDE_CODE_ENTRYPOINT?.startsWith("sdk");
/** What a session gets when there is no note to show: no store yet, or a broken one. */
const rulesOnly = () => `# kb\n${rules}\n`;

try {
  let cwd = process.cwd();
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(await Bun.stdin.text()) ?? {};
    if (typeof input.cwd === "string" && input.cwd) cwd = input.cwd;
  } catch {
    // no stdin or not JSON: use the process directory
  }
  const store = new Store();
  // The repo is found before the settings are read: `kb status` finds the project folder the same way.
  const repo = resolveRepo(cwd, store);
  const projectDir = process.env.CLAUDE_PROJECT_DIR || repo.root || cwd;
  if (!autoMemoryOn(process.env, projectDir)) rules = SAVE_RULE;
  // A save by itself is for a session that a person watches: not a headless run, and not a subagent, which does not end the session.
  if (attended() && !input.agent_id) rules = rules.replace(SAVE_RULE, `${SAVE_RULE}\n${CHECKPOINT_RULE}`);
  // The notes a trigger loaded before a compaction or a /clear are gone from the context, so they may load again.
  if (input.source === "compact" || input.source === "clear") forgetSeen(store, input.session_id);
  // HOLDBACK: the session id picks the arm, so a resume, a compaction and a /clear stay in one.
  const context = buildContext(store, cwd, typeof input.session_id === "string" ? input.session_id : undefined);
  const { text } = context;
  const session = typeof input.session_id === "string" && !input.agent_id ? input.session_id : undefined;
  const fresh = (input.source === "startup" || input.source === "clear") && !input.agent_id && attended();

  // True after a compaction that came after the last save of the session.
  let behind = false;
  if (store.exists()) {
    // A session that ended with no checkpoint and starts again is live: the user resumed it. Its
    // record goes, so no other session recovers it while it works. Its next end records it again.
    if (session) reopenSession(store, session);

    if (input.source === "compact" && session) {
      // A checkpoint before the compaction saves only what came before it. What it did not save
      // now lives only in the summary, so `kb status` lists the session until it saves again.
      const at = savedAt(store, session);
      // A prompt of the user or a tool call that is not kb is new work, which the save did not hold.
      const went = at !== null && typeof input.transcript_path === "string" && workAfter(input.transcript_path, at) === true;
      if (at === null || went) {
        recordCompacted(store, session, cwd);
        behind = true;
      }
    }
  }

  // The stale checks run git once per commit, so they never run here. This reads the last
  // count and, when it is out of date, starts the checks in the background for next time.
  const stale = store.exists() ? cachedStaleCount(store, repo.scope, repo.head) : null;
  // The index is how a note reaches a session. Index lines that do not fit mean notes are invisible.
  // HOLDBACK: the arm hides notes by its old limits, which no audit changes. So the items count
  // what the new policy hides, as `kb budget` does.
  const counted = context.holdback && store.exists() ? contextFor(store, repo.scope, repo.root) : context;

  // One line about kb, and only at the start of a new session (startup or /clear, never a subagent,
  // a resume, a compaction or a fork). The part that did something comes at every such start, for
  // what happened since the start before it in this checkout (cli/window.ts). The part that waits
  // for the user comes at most once per day and checkout: a script or a second window that starts
  // many sessions must not get it in each. A headless run gets no line, takes no claim of the day
  // and leaves the window alone, so the next start with a person still gets both. The sessions of
  // other directories are measured only when the waiting part can come, so no transcript of
  // another directory is read at the others. With no store, a claim cannot be kept, so the
  // waiting part (the auto memory item) comes at every such start until the store exists.
  // The claim is a file made with "wx", so of two sessions that start together only one gets it.
  const head = text ? text.replace(SAVE_RULE, rules) : rulesOnly();
  let output = head;
  // After a compaction the agent saves by itself, as it does at a breakpoint: never in a headless run or a subagent.
  if (behind && attended() && !input.agent_id && head.length + COMPACTED_RULE.length + 2 <= OUTPUT_LIMIT) output = `${head}\n${COMPACTED_RULE}\n`;
  let window: Window | null = null;
  let key = "";
  let didItems = 0;
  if (fresh) {
    // The window is reserved before the items are read, in one locked step, so no action is counted by two starts.
    // It waits for the lock only as long as the hook can spare. With less time left the start prints
    // its notes with no part for what kb did, and a later start counts those actions.
    key = checkoutKey(repo.root, cwd);
    const spare = HOOK_MS - performance.now() - AFTER_WINDOW_MS;
    if (spare > 0) window = openWindow(store, key, session, { waitMs: Math.min(LOCK_WAIT_MS, spare) });
    const dayKey = `kb: digest ${key}`;
    const due = !claimedToday(store, dayKey);
    const items = findItems(lookFor(store, cwd, { session, repo, window, computeStale: false, context: counted, elsewhere: due }), due ? ["wait", "did"] : ["did"]);
    didItems = items.filter((item) => item.part === "did").length;
    // Output over the limit becomes a file preview. The line is short and left out when it does not fit.
    const fits = (line: string | null) => (line && head.length + line.length + 2 <= OUTPUT_LIMIT ? `${head}\n${line}\n` : null);
    const whole = fits(digestLine(items, due));
    if (whole && due && items.some((item) => item.part === "wait")) {
      // The day is claimed only for a line that is in the output. A start that loses the claim
      // to another one shows what it did, and not what waits.
      output = !store.exists() || firstToday(store, dayKey) ? whole : (fits(digestLine(items, false)) ?? head);
    } else {
      output = whole ?? (due ? (fits(digestLine(items, false)) ?? head) : head);
    }
  }
  // False when the digest line had no room for what it counted. Read before more lines are added.
  const countedFits = didItems === 0 || output !== head;
  // A rule that kb wrote into a repo file stays uncommitted until the user commits it, and the guard
  // in the skill text lives only in the session that wrote it. So a session of a person that starts
  // in that repo (new, after a /clear, or after a compaction) is told to leave the file out of
  // unrelated commits. With no record for this checkout there is no git call. The line comes
  // before the check of open work, which takes what room is left.
  if (
    store.exists() &&
    repo.root &&
    attended() &&
    !input.agent_id &&
    (input.source === "startup" || input.source === "clear" || input.source === "compact") &&
    !agentMadeT3Thread() &&
    !process.env[RECOVER_ENV] &&
    !process.env[RUN_ENV]
  ) {
    const line = uncommittedRuleLine(store, repo.root, () => Math.min(800, HOOK_MS - performance.now() - AFTER_WINDOW_MS));
    if (line && output.length + line.length + 2 <= OUTPUT_LIMIT) output = `${output}\n${line}\n`;
  }
  // At the new start of a session a person watches, the agent checks one old open-work note. In T3
  // Code that is a thread the user started. The line comes last, so it never takes the room of the
  // notes or of the digest line. A recovery run or an audit agent gets none.
  let check: Check | null = null;
  if (fresh && store.exists() && !agentMadeT3Thread() && !process.env[RECOVER_ENV] && !process.env[RUN_ENV]) {
    try {
      check = handOutCheck(store, repo.scope, OUTPUT_LIMIT - output.length - 2);
      if (check) output = `${output}\n${check.line}\n`;
    } catch {
      // the next start tries again
    }
  }
  if (store.exists() && text && !stale?.fresh) detached(store, ["stale", "--repo", cwd, "--quiet"]);
  // The reservation is final only when the output is written. A start that dies first gives it back.
  // So does a start whose line has no room for what it counted: the next start counts it.
  const wrote = await new Promise<boolean>((done) => process.stdout.write(output, (error) => done(!error)));
  // The note of the check is marked only now, so a start whose output is lost leaves it due.
  check?.settle(wrote);
  if (window) settle(store, key, window, wrote && countedFits, Math.max(0, HOOK_MS - performance.now() - AFTER_SETTLE_MS));
  // The log comes after the output, so it can never change or delay what the session gets.
  const { briefs, index, bodies } = context.charsBy;
  logEvent(store, {
    ev: "start",
    ...hookWho(input),
    scope: context.scope ?? "global",
    source: typeof input.source === "string" ? input.source : "unknown",
    // HOLDBACK: the flag says which policy this start had. Only the hold-back arm has bodies.
    holdback: context.holdback,
    briefs: context.briefs,
    bodies: context.bodies,
    index: context.index,
    triggerOnly: context.triggerOnly,
    // In no session: the index line did not fit the character budget. HOLDBACK: or the note is over an old limit of the arm.
    hidden: context.hidden,
    chars: { fixed: output.length - briefs - index - bodies, briefs, index, bodies, total: output.length },
  });
  // Recover past sessions that ended with no /kb:save, in a detached process that the hook does
  // not wait for. Only at the new start of a session a person watches, never in a recovery run.
  if (fresh && store.exists() && !process.env[RECOVER_ENV] && wanted(store, session)) startRecovery(store, cwd, session);
  // The weekly audit of this repo or of the global notes, in a detached process too. Only at the
  // new start of a session a person watches, never in a recovery run or an audit agent.
  // A fault of the scheduler stays here: the output is written, and the sync below still starts.
  if (fresh && store.exists() && !process.env[RECOVER_ENV] && !process.env[RUN_ENV]) {
    try {
      const weekly = dueScope(store, repo, stale?.notes ?? null, counted.hiddenBy);
      if (weekly) startAutoAudit(store, weekly.scope, weekly.root, weekly.signal);
    } catch {
      // the next start tries again
    }
  }
  // Fetch changes from other machines in the background, at most once per 5 minutes.
  kickSync(store, 5 * 60_000);
} catch {
  // The rules for saving reach every session, also one with a broken store: `kb add` says what is wrong.
  process.stdout.write(rulesOnly());
}
process.exit(0);
