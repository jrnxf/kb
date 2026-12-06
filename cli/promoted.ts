// A moved note says that its rule is in an instruction file, and no session gets the note. That file is
// outside the store, so a git revert in the store, or an edit of the file, can leave the rule nowhere.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_FILES } from "./instructions.ts";
import { checkoutsOnDisk, repoRoot } from "./repos.ts";
import type { RepoInfo } from "./scope.ts";
import { type Store, type StoredNote, tilde } from "./store.ts";

/** The text of a file: null when no file is there, undefined when it cannot be read. */
function textOf(path: string): string | null | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

/** True when the text has each line of the rule, with the spaces at each end ignored. Code blocks count too. */
function holds(text: string, rule: string[]): boolean {
  const lines = new Set(text.split("\n").map((line) => line.trim()));
  return rule.every((line) => lines.has(line.trim()));
}

/**
 * The moved notes of the global scope and of this repo whose rule is not in the instruction file.
 * It reads files only, with no git call, so a session start can run it. A note with no
 * `promoted_rule`, from an older kb, is left out. So is a note when kb cannot tell: the global file
 * is not on this machine, or a file cannot be read.
 */
export function lostRules(store: Store, repo: Pick<RepoInfo, "scope" | "root">): StoredNote[] {
  if (!store.exists()) return [];
  const moved = store.notes()
    .filter((note) => note.promoted_to && note.promoted_rule && (note.scope === "global" || note.scope === repo.scope))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (moved.length === 0) return [];
  // An Apply that is not committed yet put its rule in one checkout only, so every checkout counts.
  let checkouts: string[] | undefined;
  const places = () => (checkouts ??= [...new Set([repo.root, repoRoot(store, repo.scope!)].flatMap((root) => (root ? checkoutsOnDisk(root) : [])))]);
  // Many notes name the same files, so each file is read once.
  const texts = new Map<string, string | null | undefined>();
  const read = (path: string) => {
    if (!texts.has(path)) texts.set(path, textOf(path));
    return texts.get(path);
  };
  return moved.filter((note) => {
    if (note.scope === "global") {
      const text = read(tilde(store.config().globalInstructions));
      return typeof text === "string" && !holds(text, note.promoted_rule!);
    }
    if (!repo.root) return false;
    const names = [...new Set([...REPO_FILES, note.promoted_to!, join(".claude", note.promoted_to!)])];
    return places().every((checkout) => names.every((name) => {
      const text = read(join(checkout, name));
      return text === null || (text !== undefined && !holds(text, note.promoted_rule!));
    }));
  });
}
