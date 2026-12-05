// The check of old open work. A session start gives briefs of open work, and a note is closed only
// when a save sees that it is done, so finished work can load for weeks. A new session of a person
// hands the agent one open-work note that nobody checked for a while. This reads files only: the
// agent runs git and gh, not the hook.

import { readFileSync } from "node:fs";
import { localDate } from "../cli/note.ts";
import { type Store, dropLock, takeLock, writeAtomic } from "../cli/store.ts";

/** Open work with no check for longer than this is handed out. */
export const CHECK_AFTER_DAYS = 14;
/** A note that was handed out is not handed out again for this long, whatever the agent did with it. */
export const ASK_AGAIN_DAYS = 7;

const DAY_MS = 86_400_000;
/** When each note was last handed out. Per machine, in .state/, never committed. */
const MARKS = "open-work-checks.json";

/**
 * True in a T3 Code thread that an agent made: a delegate, a subagent or a thread started over MCP.
 * The user does not watch it as their own, and Claude Code says nothing that tells it apart: the
 * entrypoint is "t3-code" in both. So this DEPENDS ON THE FORMAT OF T3'S THREAD IDS: T3 sets
 * T3CODE_THREAD_ID, the id of an agent-made thread starts with "mcp:" or "thread:", and a thread
 * that the user starts has a plain UUID. If T3 changes its ids, change this rule.
 */
export const agentMadeT3Thread = (env: Record<string, string | undefined> = process.env) => /^(mcp|thread):/.test(env.T3CODE_THREAD_ID ?? "");

/** The one line for one note. `kb trash --auto` lists the move in `kb status`, with the restore that takes it back. */
const checkLine = (id: string, lastVerified: string) =>
  `kb: open work ${id} had no check since ${localDate(lastVerified)}. Read it with \`kb show ${id}\`, then check it with git (log, branch, anchored files) and gh (the PRs and issues it names). Done means its PR merged or closed and no step of Next is left. An open PR, an unmerged branch or a failing check is not done: keep it, or update Next. Still true: \`kb verify ${id}\`. Moved on: update its Next line with \`kb add\`. Done: \`kb trash --auto ${id}\`. Cannot tell: change nothing. Then tell the user in a line of its own what you did with this note, and go on with the task.`;

function readMarks(path: string): Map<string, string> {
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, string>));
  } catch {
    return new Map(); // no mark yet, or a broken file: the next hand-out writes it again
  }
}

export interface Check {
  line: string;
  /**
   * Call it once, after the write of the output. It marks the note as handed out only when `wrote`
   * is true, and it gives the lock back. It does not throw.
   */
  settle(wrote: boolean): void;
}

/**
 * The check of the oldest open work of the scope that is due, or null. Also null when its line has
 * more than `room` characters. `scope` null: outside any repo, where the briefs are the global open
 * work. A note that no person read is in no session start, so it is not here either.
 *
 * The caller holds a lock from here to `settle`: of two sessions that start together, the one that
 * finds the lock taken gets no note, so they never get the same one. The lock of a start that died
 * goes to the next one, which finds the note still due.
 */
export function handOutCheck(store: Store, scope: string | null, room: number, now = Date.now()): Check | null {
  const own = scope ?? "global";
  const old = store
    .notes()
    .filter((n) => n.kind === "open-work" && n.scope === own && !n.promoted_to && !n.unconfirmed && now - Date.parse(n.last_verified) > CHECK_AFTER_DAYS * DAY_MS)
    .sort((a, b) => a.last_verified.localeCompare(b.last_verified) || a.id.localeCompare(b.id));
  if (old.length === 0) return null;
  const lock = store.statePath("open-work-lock");
  const token = takeLock(lock, { waitMs: 0, staleMs: 10_000 });
  if (token === undefined) return null;
  const path = store.statePath(MARKS);
  const marks = new Map([...readMarks(path)].filter(([, at]) => now - Date.parse(at) < ASK_AGAIN_DAYS * DAY_MS));
  const note = old.find((n) => !marks.has(n.id));
  const line = note && checkLine(note.id, note.last_verified);
  if (!note || !line || line.length > room) {
    dropLock(lock, token);
    return null;
  }
  return {
    line,
    settle(wrote) {
      try {
        if (wrote) writeAtomic(path, `${JSON.stringify(Object.fromEntries(marks.set(note.id, new Date(now).toISOString())))}\n`);
      } catch {
        // no mark: the note stays due, and a later start hands it out again
      } finally {
        dropLock(lock, token);
      }
    },
  };
}
