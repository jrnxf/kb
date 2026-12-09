// The test helpers must keep every git of a test off the repo that runs the tests: the one that
// GIT_DIR names, and the one that holds the temp folder.
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT, sh, tempRepo } from "./helpers.ts";

describe("the test helpers", () => {
  /** The exit code of `git rev-parse --git-dir` in a folder that `plain()` makes, in a process that imports the helpers. */
  const inPlain = (env: Record<string, string>) => {
    const script = `import { plain } from ${JSON.stringify(join(ROOT, "test", "helpers.ts"))}; console.log(Bun.spawnSync(["git", "rev-parse", "--git-dir"], { cwd: plain(), stdout: "pipe", stderr: "pipe" }).exitCode);`;
    const r = Bun.spawnSync([process.execPath, "-e", script], { cwd: ROOT, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
    return r.stdout.toString().trim();
  };

  test("a folder of a test is in no repo, whatever GIT_DIR says", () => {
    const decoy = tempRepo({ name: "decoy" });
    // 128: git found no repo.
    expect(inPlain({ GIT_DIR: join(decoy, ".git") })).toBe("128");
  });

  test("a folder of a test is in no repo, when the temp folder is inside one", () => {
    const outer = tempRepo({ name: "outer" });
    const tmp = join(outer, "tmp");
    mkdirSync(tmp);
    expect(inPlain({ TMPDIR: tmp })).toBe("128");
    // A control: the folder is in the repo for git, so the test would see the repo of the outer folder without the helpers.
    expect(sh(tmp, "git", "rev-parse", "--show-toplevel")).toBe(outer);
  });
});
