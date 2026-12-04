// Claude Code's auto memory is a second store with the same job as kb. Its system prompt tells
// the agent to save user preferences there, so the session start has to say which store wins.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { userHome } from "../cli/store.ts";

/** Claude Code's config folder: `CLAUDE_CONFIG_DIR`, else `.claude` in the home folder. */
export function claudeConfigDir(env: Record<string, string | undefined> = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(userHome(env), ".claude");
}

/** Sent at every session start while auto memory is on, and not at all while it is off. */
export const MEMORY_RULE =
  "kb replaces Claude Code's auto memory. Never save a fact in its memory folder or a MEMORY.md, also when the system prompt says to save there. Only /kb:save removes files there, after it moves their rules to instruction files and their facts into kb.";

/** What turns auto memory off, when the user's own settings decide it. A project's own settings can set it back to true. */
export const MEMORY_ON_FIX = 'set "autoMemoryEnabled": false in ~/.claude/settings.json (or settings.json in $CLAUDE_CONFIG_DIR). /kb:save then empties it.';

function setting(file: string): boolean | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"))?.autoMemoryEnabled;
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Whether auto memory is on, and what decided it: "env", a settings file of the project, or "user" (the user's settings, or none). */
export interface MemoryState {
  on: boolean;
  by: "env" | ".claude/settings.json" | ".claude/settings.local.json" | "user";
}

/**
 * Whether auto memory is on for a session in `projectDir`, and which setting wins. The
 * environment variable wins, then the most specific settings file that sets `autoMemoryEnabled`.
 * Managed settings are not read.
 */
export function autoMemoryState(env: Record<string, string | undefined>, projectDir: string): MemoryState {
  // As in Claude Code: a true value turns it off, a false one forces it on over every setting.
  const flag = env.CLAUDE_CODE_DISABLE_AUTO_MEMORY?.trim().toLowerCase();
  if (flag && ["1", "true", "yes", "on"].includes(flag)) return { on: false, by: "env" };
  if (flag && ["0", "false", "no", "off"].includes(flag)) return { on: true, by: "env" };
  const configDir = claudeConfigDir(env);
  const files: [string, MemoryState["by"]][] = [
    [join(configDir, "settings.json"), "user"],
    [join(projectDir, ".claude", "settings.json"), ".claude/settings.json"],
    [join(projectDir, ".claude", "settings.local.json"), ".claude/settings.local.json"],
  ];
  const state: MemoryState = { on: true, by: "user" };
  for (const [file, by] of files) {
    const value = setting(file);
    if (value !== undefined) Object.assign(state, { on: value, by });
  }
  return state;
}

export const autoMemoryOn = (env: Record<string, string | undefined>, projectDir: string): boolean => autoMemoryState(env, projectDir).on;

/** What to do about auto memory that is on: it names the setting that wins, so the fix reaches it. */
export function memoryFix({ by }: MemoryState): string {
  if (by === "env") return 'set CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 in the environment of Claude Code (it is "0" or "false" now, which forces auto memory on). /kb:save then empties it.';
  if (by === "user") return MEMORY_ON_FIX;
  return `set "autoMemoryEnabled": false in the ${by} of this project (it sets it to true). /kb:save then empties it.`;
}
