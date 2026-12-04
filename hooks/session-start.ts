// Reads the SessionStart JSON on stdin and prints `kb context` for the session's directory (the
// open work of the repo in short form, and the index), the rule for where rules and facts go, and
// at most one digest line (hooks/status.ts). With the other files in hooks/ and the skills, this is the only
// code that knows about Claude Code. After the output it adds one `start` line to the event log:
// which notes this session got, and in what form.

import { forgetSeen } from "../cli/by-path.ts";
import { SAVE_RULE, buildContext, contextFor } from "../cli/context.ts";
import { hookWho, logEvent } from "../cli/log.ts";
import { resolveRepo } from "../cli/scope.ts";
import { claimedToday, firstToday, recordCompacted, reopenSession, savedAt } from "../cli/session.ts";
import { cachedStaleCount } from "../cli/stale.ts";
import { Store } from "../cli/store.ts";
import { detached, kickSync } from "../cli/sync.ts";
import { MEMORY_RULE, autoMemoryOn } from "./auto-memory.ts";
import { CHECKPOINT_RULE } from "./checkpoint-rule.ts";
import { digestLine, findItems, lastStart } from "./status.ts";
import { promptAfter } from "./transcript.ts";

/** Claude Code shows SessionStart output above 10,000 characters as a file preview. */
const OUTPUT_LIMIT = 9900;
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
  const memoryOn = autoMemoryOn(process.env, process.env.CLAUDE_PROJECT_DIR || cwd);
  if (!memoryOn) rules = SAVE_RULE;
  // Nobody reads the line in a headless run, and a subagent does not end the session.
  if (attended() && !input.agent_id) rules = rules.replace(SAVE_RULE, `${SAVE_RULE}\n${CHECKPOINT_RULE}`);
  const store = new Store();
  // The notes a trigger loaded before a compaction or a /clear are gone from the context, so they may load again.
  if (input.source === "compact" || input.source === "clear") forgetSeen(store, input.session_id);
  // HOLDBACK: the session id picks the arm, so a resume, a compaction and a /clear stay in one.
  const context = buildContext(store, cwd, typeof input.session_id === "string" ? input.session_id : undefined);
  const { text } = context;
  let line: string | null = null;
  let since: string | null | undefined;

  if (store.exists()) {
    const repo = resolveRepo(cwd, store);
    const session = typeof input.session_id === "string" && !input.agent_id ? input.session_id : undefined;
    // A session that ended with no checkpoint and starts again is live: the user resumed it. Its
    // record goes, so no other session recovers it while it works. Its next end records it again.
    if (session) reopenSession(store, session);

    if (input.source === "compact" && session) {
      // A checkpoint before the compaction saves only what came before it. What it did not save
      // now lives only in the summary, so `kb status` lists the session until it saves again.
      const at = savedAt(store, session);
      const went = at !== null && typeof input.transcript_path === "string" && promptAfter(input.transcript_path, at) !== null;
      if (at === null || went) recordCompacted(store, session, cwd);
    }

    // The stale checks run git once per commit, so they never run here. This reads the last
    // count and, when it is out of date, starts the checks in the background for next time.
    const stale = cachedStaleCount(store, repo.scope, repo.head);
    // The index is how a note reaches a session. Index lines that do not fit mean notes are invisible.
    // HOLDBACK: the arm hides notes by its old limits, which no audit changes. So the items count
    // what the new policy hides, as `kb budget` does.
    const counted = context.holdback ? contextFor(store, repo.scope, repo.root) : context;

    // One line about kb, and only at the start of a new session. The part that waits for the user
    // comes at most once per day and checkout: a script or a second window that starts many
    // sessions must not get it in each. A headless run gets no line and takes no claim of the day,
    // so the next start with a person still gets it. The sessions of other directories are measured
    // only when that line can come, so no transcript of another directory is read at the others.
    const fresh = (input.source === "startup" || input.source === "clear") && !input.agent_id;
    const dayKey = `kb: digest ${repo.root ?? cwd}`;
    const due = fresh && attended() && !claimedToday(store, dayKey);
    if (fresh && attended()) since = lastStart(store);
    const items = findItems(
      { store, cwd, repo, session, projectDir: process.env.CLAUDE_PROJECT_DIR || cwd, context: () => counted, staleNotes: () => stale?.notes ?? null, elsewhere: due, since: since ?? null },
      due ? ["wait", "did"] : fresh && attended() ? ["did"] : [],
    );
    // The claim is a file made with "wx", so of two sessions that start together only one gets it.
    line = digestLine(items, due && items.some((item) => item.part === "wait") && firstToday(store, dayKey));
    if (text && !stale?.fresh) detached(store, ["stale", "--repo", cwd, "--quiet"]);
  }

  // The auto memory rule goes right under the save rule, so the two read as one instruction.
  // It comes at every start, also after a compaction, because it must hold for the whole session.
  const head = text ? text.replace(SAVE_RULE, rules) : rulesOnly();
  // Output over the limit becomes a file preview. The line is short and left out when it does not fit.
  const output = line && head.length + line.length + 2 <= OUTPUT_LIMIT ? `${head}\n${line}\n` : head;
  process.stdout.write(output);
  // The log comes after the output, so it can never change or delay what the session gets.
  const { briefs, index, bodies } = context.charsBy;
  logEvent(store, {
    ev: "start",
    ...hookWho(input),
    scope: context.scope ?? "global",
    source: typeof input.source === "string" ? input.source : "unknown",
    // HOLDBACK: the flag says which policy this start had. Only the hold-back arm has bodies.
    holdback: context.holdback,
    ...(attended() ? {} : { headless: true as const }),
    ...(since === undefined ? {} : { since }),
    briefs: context.briefs,
    bodies: context.bodies,
    index: context.index,
    triggerOnly: context.triggerOnly,
    // In no session: the index line did not fit the character budget. HOLDBACK: or the note is over an old limit of the arm.
    hidden: context.hidden,
    chars: { fixed: output.length - briefs - index - bodies, briefs, index, bodies, total: output.length },
  });
  // Fetch changes from other machines in the background, at most once per 5 minutes.
  kickSync(store, 5 * 60_000);
} catch {
  // The rules for saving reach every session, also one with a broken store: `kb add` says what is wrong.
  process.stdout.write(rulesOnly());
}
process.exit(0);
