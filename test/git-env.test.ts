// kb must act on the folder that it is given, never on the repo that the shell names. The shell of
// a git hook or of `git rebase -x` sets GIT_DIR and more, and a kb that Claude Code starts inherits it.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { kb, sh, tempRepo, tempStore } from "./helpers.ts";

/** Everything that a write to a repo would change: refs, index, work tree and objects. */
const state = (repo: string) => ["for-each-ref", "ls-files -s", "status --porcelain", "count-objects", "reflog"].map((args) => sh(repo, "git", ...args.split(" "))).join("\n--\n");

describe("kb and the git variables of the shell", () => {
  // A git hook that starts Claude Code, and `git rebase -x`, set GIT_DIR: the store must still get its own commits.
  for (const [name, vars] of [
    ["GIT_DIR", (decoy: string) => ({ GIT_DIR: join(decoy, ".git") })],
    ["GIT_DIR and GIT_INDEX_FILE", (decoy: string) => ({ GIT_DIR: join(decoy, ".git"), GIT_INDEX_FILE: join(decoy, ".git", "index") })],
    ["GIT_DIR and GIT_WORK_TREE", (decoy: string) => ({ GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy })],
  ] as const) {
    test(`a write to the store does not touch the repo that ${name} names`, () => {
      const decoy = tempRepo({ name: "decoy" });
      const before = state(decoy);
      const store = tempStore();
      const commits = () => Number(sh(store.home, "git", "rev-list", "--count", "--all"));
      const had = commits();
      expect(kb(store, ["add", "--json"], { stdin: JSON.stringify({ title: "A note", kind: "gotcha", body: "A note that a git hook writes.", scope: "global" }), env: vars(decoy) }).code).toBe(0);
      expect(commits()).toBeGreaterThan(had);
      expect(state(decoy)).toBe(before);
    });
  }

  test("the scope of a folder is the repo of the folder, not the repo that GIT_DIR names", () => {
    const repo = tempRepo({ remote: "git@github.com:acme/billing.git" });
    const decoy = tempRepo({ name: "decoy", remote: "git@github.com:acme/decoy.git" });
    const scope = (env: Record<string, string>) => kb(tempStore(), ["scope", "--json"], { cwd: repo, env }).json.scope;
    expect(scope({})).toBe("github.com/acme/billing");
    expect(scope({ GIT_DIR: join(decoy, ".git") })).toBe("github.com/acme/billing");
  });
});
