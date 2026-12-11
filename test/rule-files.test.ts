// The line of a session start that says an instruction file holds a rule that kb wrote and nobody
// committed (cli/rule-files.ts). Without it, the guard that keeps the file out of the agent's later
// commits lives only in the session that wrote the rule.
import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, kb, machineConfig, plain, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

const HOOK = join(ROOT, "hooks", "session-start.sh");
const CONFIG = tempDir("kb-claude-");
writeFileSync(join(CONFIG, "settings.json"), JSON.stringify({ autoMemoryEnabled: false }));
const RECORDS = (store: { home: string }) => join(store.home, ".state", "rule-files.json");
const records = (store: { home: string }) => JSON.parse(readFileSync(RECORDS(store), "utf8")) as unknown[];
const LINE = /^kb: (\S+) holds a rule that kb wrote and nobody committed\. Leave it out of unrelated commits: stage files by name, never with `git add -A`\. Commit it on its own when the user asks\.$/m;
const HUMAN = { entrypoint: "t3-code", env: { T3CODE_THREAD_ID: "3f9c2a71-8d4e-4b6a-9c1f-5e2d7a0b6c43" } };

/** A store that does nothing by itself, and a repo whose AGENTS.md is committed. */
function setup() {
  const store = tempStore();
  machineConfig(store, { sync: false, recoverPerDay: 0, auditEveryDays: 0 });
  putNote(store, { id: "n" });
  const repo = tempRepo({ remote: "git@github.com:acme/billing.git" });
  writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\n- Run the tests.\n");
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-q", "-m", "agents");
  return { store, repo };
}

/** What a skill does: add a line to the file, then tell kb. */
function writeRule(store: { home: string }, repo: string, file = "AGENTS.md") {
  appendFileSync(join(repo, file), "- Never use var.\n");
  const done = kb(store.home, ["instructions", "--repo", repo, "--json", "--wrote"]);
  expect(done.code).toBe(0);
  return done;
}

interface Start {
  source?: string;
  agent?: string;
  entrypoint?: string;
  env?: Record<string, string | undefined>;
  path?: string;
}

function start(home: string, cwd: string, o: Start = {}): string {
  const r = Bun.spawnSync([HOOK], {
    cwd: plain(),
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: undefined, CLAUDE_PROJECT_DIR: undefined, CLAUDE_CONFIG_DIR: CONFIG, CLAUDE_CODE_ENTRYPOINT: o.entrypoint ?? "cli", KB_HOME: home, PATH: o.path ?? process.env.PATH, ...o.env },
    stdin: Buffer.from(JSON.stringify({ session_id: "s", cwd, hook_event_name: "SessionStart", source: o.source ?? "startup", ...(o.agent ? { agent_id: o.agent } : {}) })),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
}

/** A `git` ahead on the PATH that runs `body` first. The body can end the call, or fall through to the real git. */
function gitStub(body: string): string {
  const bin = tempDir("kb-git-");
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${body}\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}

describe("the line about a rule that kb wrote and nobody committed", () => {
  test("a new start after the rule is written gives the line, and a start after the commit gives none and drops the record", () => {
    const { store, repo } = setup();
    expect(start(store.home, repo)).not.toMatch(LINE);

    const done = writeRule(store, repo);
    expect(done.json.recorded).toBe(true);
    expect(records(store)).toEqual([{ scope: "github.com/acme/billing", root: realpathSync(repo), path: join(repo, "AGENTS.md"), hash: expect.stringMatching(/^[0-9a-f]{64}$/), at: expect.any(String) }]);

    // A first start, a /clear and a compaction: the session that wrote the rule is gone from each.
    for (const source of ["startup", "clear", "compact"]) expect(start(store.home, repo, { source }).match(LINE)?.[1]).toBe("AGENTS.md");
    // A start in a folder of the repo is a start in the repo.
    mkdirSync(join(repo, "src"));
    expect(start(store.home, join(repo, "src"))).toMatch(LINE);

    sh(repo, "git", "add", "AGENTS.md");
    sh(repo, "git", "commit", "-q", "-m", "Add a rule");
    expect(start(store.home, repo)).not.toMatch(LINE);
    expect(records(store)).toEqual([]);
    // The record is gone for good: an edit that nobody made through kb gets no line.
    appendFileSync(join(repo, "AGENTS.md"), "- A line by hand.\n");
    expect(start(store.home, repo)).not.toMatch(LINE);
  });

  test("the line comes after the notes, inside the output limit", () => {
    const { store, repo } = setup();
    writeRule(store, repo);
    const out = start(store.home, repo);
    expect(out.length).toBeLessThan(9900);
    expect(out.indexOf("### n [gotcha]")).toBeGreaterThan(-1);
    expect(out.indexOf("### n [gotcha]")).toBeLessThan(out.search(LINE));
  });

  test("a new file that git does not track yet is a rule that `git add -A` sweeps in", () => {
    const store = tempStore();
    machineConfig(store, { sync: false, recoverPerDay: 0, auditEveryDays: 0 });
    putNote(store, { id: "n" });
    const repo = tempRepo({ remote: "git@github.com:acme/billing.git" });
    writeFileSync(join(repo, "CLAUDE.md"), "- Never use var.\n");
    expect(kb(store.home, ["instructions", "--repo", repo, "--json", "--wrote"]).json.recorded).toBe(true);
    expect(start(store.home, repo).match(LINE)?.[1]).toBe("CLAUDE.md");
  });

  test("a file that is gone, or that git ignores, loses its record with no line", () => {
    const { store, repo } = setup();
    writeRule(store, repo);
    sh(repo, "rm", "AGENTS.md");
    expect(start(store.home, repo)).not.toMatch(LINE);
    expect(records(store)).toEqual([]);

    const other = tempRepo();
    writeFileSync(join(other, "CLAUDE.md"), "- Never use var.\n");
    expect(kb(store.home, ["instructions", "--repo", other, "--json", "--wrote"]).json.recorded).toBe(true);
    appendFileSync(join(other, ".git", "info", "exclude"), "CLAUDE.md\n");
    expect(start(store.home, other)).not.toMatch(LINE);
    expect(records(store)).toEqual([]);
  });

  test("a start with no record runs no git status, and a start with one runs exactly one", () => {
    const { store, repo } = setup();
    const calls = join(tempDir(), "git-calls");
    const path = gitStub('echo "$*" >> "$KB_TEST_GIT_CALLS"');
    const statusCalls = (source = "startup") => {
      writeFileSync(calls, "");
      start(store.home, repo, { source, path, env: { KB_TEST_GIT_CALLS: calls } });
      return readFileSync(calls, "utf8").split("\n").filter((call) => /(^| )status( |$)/.test(call));
    };
    expect(statusCalls()).toEqual([]);
    expect(existsSync(RECORDS(store))).toBe(false);
    writeRule(store, repo);
    expect(statusCalls()).toEqual([expect.stringContaining("status --porcelain -- AGENTS.md")]);
    // A record of another repo costs this repo's start no call.
    const other = tempRepo({ remote: "git@github.com:acme/web.git" });
    expect(start(store.home, other, { path, env: { KB_TEST_GIT_CALLS: calls } })).not.toMatch(LINE);
  });

  test("a git that fails or hangs leaves the record, and the start still prints its notes", () => {
    const { store, repo } = setup();
    writeRule(store, repo);
    // Only a call of `status` fails: the other calls of the start run the real git.
    const failing = start(store.home, repo, { path: gitStub('case " $* " in *" status "*) echo broken >&2; exit 1;; esac') });
    expect(failing).not.toMatch(LINE);
    expect(failing).toContain("### n [gotcha]");
    expect(records(store)).toHaveLength(1);
    // The next start asks again.
    expect(start(store.home, repo)).toMatch(LINE);

    // A git that hangs costs the start its time limit and no more.
    const started = performance.now();
    const hung = start(store.home, repo, { path: gitStub('case " $* " in *" status "*) exec sleep 30;; esac') });
    expect(performance.now() - started).toBeLessThan(4500);
    expect(hung).toContain("### n [gotcha]");
    expect(hung).not.toMatch(LINE);
    expect(records(store)).toHaveLength(1);
  });

  // Each quiet start has a twin on the same store that gets the line, so only the one difference keeps it quiet.
  for (const [name, options] of [
    ["a headless run", { entrypoint: "sdk-cli" }],
    ["a subagent", { agent: "a1" }],
    ["a resume", { source: "resume" }],
    ["a recovery run", { env: { KB_RECOVER_RUN: "1" } }],
    ["an audit agent", { env: { KB_AUDIT_RUN: "1" } }],
    ["a T3 Code thread that an agent made over MCP", { entrypoint: "t3-code", env: { T3CODE_THREAD_ID: "mcp:3f9c2a71-8d4e-4b6a-9c1f-5e2d7a0b6c43" } }],
    ["a T3 Code subagent thread", { entrypoint: "t3-code", env: { T3CODE_THREAD_ID: "thread:3f9c2a71-8d4e-4b6a-9c1f-5e2d7a0b6c43" } }],
  ] as [string, Start][]) {
    test(`${name} gets no line, and the record stays for a session of a person`, () => {
      const { store, repo } = setup();
      writeRule(store, repo);
      const calls = join(tempDir(), "git-calls");
      writeFileSync(calls, "");
      expect(start(store.home, repo, { ...options, path: gitStub('echo "$*" >> "$KB_TEST_GIT_CALLS"'), env: { ...options.env, KB_TEST_GIT_CALLS: calls } })).not.toMatch(LINE);
      // It does not even ask git: the file is not its business.
      expect(readFileSync(calls, "utf8")).not.toMatch(/(^| )status( |$)/m);
      expect(records(store)).toHaveLength(1);
      expect(start(store.home, repo, HUMAN)).toMatch(LINE);
    });
  }

  test("a start in another repo, or in none, gets no line", () => {
    const { store, repo } = setup();
    writeRule(store, repo);
    expect(start(store.home, tempRepo({ remote: "git@github.com:acme/web.git" }))).not.toMatch(LINE);
    expect(start(store.home, plain())).not.toMatch(LINE);
    expect(records(store)).toHaveLength(1);
  });

  test("a second rule into the same file leaves one record, and a file that leads out of the repo gets none", () => {
    const { store, repo } = setup();
    writeRule(store, repo);
    writeRule(store, repo);
    expect(records(store)).toHaveLength(1);

    const other = tempRepo();
    const elsewhere = join(tempDir(), "shared.md");
    writeFileSync(elsewhere, "# Shared\n");
    symlinkSync(elsewhere, join(other, "CLAUDE.md"));
    const done = kb(store.home, ["instructions", "--repo", other, "--json", "--wrote"]);
    expect(done.json.recorded).toBeUndefined();
    expect(records(store)).toHaveLength(1);
  });

  test("a file of a repo nested in the checkout keeps its record, and a start in that repo names it", () => {
    const { store, repo } = setup();
    const inner = join(repo, "vendor", "tool");
    mkdirSync(inner, { recursive: true });
    sh(inner, "git", "init", "-q");
    writeFileSync(join(inner, "CLAUDE.md"), "- Never use var.\n");
    expect(kb(store.home, ["instructions", "--repo", inner, "--json", "--wrote"]).json.recorded).toBe(true);
    // The outer repo cannot tell whether the inner file is committed: the record stays, with no line.
    expect(start(store.home, repo)).not.toMatch(LINE);
    expect(records(store)).toHaveLength(1);
    expect(start(store.home, inner).match(LINE)?.[1]).toBe("CLAUDE.md");
  });

  test("a record of a checkout that is gone is dropped at the next start anywhere", () => {
    const { store, repo } = setup();
    const gone = tempRepo();
    writeFileSync(join(gone, "CLAUDE.md"), "- Never use var.\n");
    expect(kb(store.home, ["instructions", "--repo", gone, "--json", "--wrote"]).json.recorded).toBe(true);
    writeRule(store, repo);
    expect(records(store)).toHaveLength(2);
    // A file that is only away for a while (a stash, a move) keeps its record at a start elsewhere.
    renameSync(join(gone, "CLAUDE.md"), join(gone, "CLAUDE.md.away"));
    expect(start(store.home, repo)).toMatch(LINE);
    expect(records(store)).toHaveLength(2);
    sh(tempDir(), "rm", "-rf", gone);
    expect(start(store.home, repo)).toMatch(LINE);
    expect(records(store)).toEqual([expect.objectContaining({ path: join(repo, "AGENTS.md") })]);
  });
});
