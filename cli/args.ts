// The flags of each command. A flag that the command does not know is an error, so a typo never
// runs the command as if the flag were not there.

import { closest } from "./closest.ts";
import { KbError } from "./note.ts";

/** An error in how the command was called: nothing ran. Exit code 1, as for any error: 2 is an answer of `kb add`. */
export class UsageError extends KbError {}

export const USAGE_EXIT = 1;

export interface Args {
  positional: string[];
  flags: Map<string, string | true>;
}

/** "value" takes the next word, or the text after "=". "switch" takes nothing. */
type Kind = "value" | "switch";

/**
 * Every command takes these. --session and --repo also name the session and the scope that the
 * events of the command record in the log.
 */
export const GLOBAL: Record<string, Kind> = { json: "switch", help: "switch", quiet: "switch", session: "value", repo: "value" };

/** The flags of each command, on top of GLOBAL. A command that is not here takes GLOBAL only. */
export const COMMAND_FLAGS: Record<string, Record<string, Kind>> = {
  add: { file: "value", "as-of": "value", "recovered-from": "value", auto: "switch" },
  show: { check: "switch" },
  search: { scope: "value", trash: "switch", check: "switch" },
  list: { scope: "value", trash: "switch" },
  scope: { "dry-run": "switch" },
  trash: { scope: "value", auto: "switch" },
  restore: { scope: "value" },
  delete: { scope: "value" },
  purge: { scope: "value" },
  audit: { file: "value", "no-wait": "switch" },
  session: { end: "value", "all-repos": "switch" },
  rule: { from: "value" },
  log: { since: "value" },
  serve: { port: "value", "no-open": "switch" },
};

/**
 * Flags of older versions that are gone, with what to say of each. They fail with this line, so a
 * caller learns the new command and not only that the flag is unknown.
 */
const REMOVED_FLAGS: Record<string, Record<string, string>> = {
  trash: { "recovered-from": "`kb trash --recovered-from <session-id>` is now `kb session undo <session-id>`." },
  instructions: { wrote: "`kb instructions --wrote` is now `kb rule record`." },
};

/** The flags that `command` takes, by name. */
export function flagsOf(command: string | undefined): Record<string, Kind> {
  return { ...GLOBAL, ...(command ? COMMAND_FLAGS[command] : undefined) };
}

/**
 * Split the words after the command into positional words and flags. `--` ends the flags: every
 * word after it is positional, so `kb search -- --force` searches for "--force".
 */
export function parseArgs(argv: string[], command?: string): Args {
  const known = flagsOf(command);
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const where = command ? `kb ${command}` : "kb";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg !== "-") {
      throw new UsageError(`"${arg}" starts with one dash, and kb flags start with two: --${arg.slice(1)}. To use it as text, put it after --: kb ${command ?? "<command>"} -- ${arg}. Nothing ran.`);
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s) as [string, string | undefined];
    if (name === "") throw new UsageError(`"${arg}" has no flag name. Nothing ran.`);
    const kind = Object.hasOwn(known, name) ? known[name] : undefined;
    if (kind === undefined) {
      const gone = command ? REMOVED_FLAGS[command]?.[name] : undefined;
      if (gone) throw new UsageError(`${gone} Nothing ran.`);
      const guess = closest(name, Object.keys(known));
      const hint = guess.length > 0 ? ` Did you mean ${guess.map((k) => `--${k}`).join(" or ")}?` : ` It takes: ${Object.keys(known).sort().map((k) => `--${k}`).join(", ")}.`;
      throw new UsageError(`unknown flag --${name} for ${where}.${hint} Nothing ran.`);
    }
    if (kind === "value") {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
      flags.set(name, value);
    } else {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value. Nothing ran.`);
      flags.set(name, true);
    }
  }
  return { positional, flags };
}
