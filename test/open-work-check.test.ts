// The line of a session start that hands the agent an old open-work note to check (hooks/open-work-check.ts).
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handOutCheck } from "../hooks/open-work-check.ts";
import { ROOT, daysAgo, machineConfig, plain, putNote, tempDir, tempRepo, tempStore } from "./helpers.ts";

const HOOK = join(ROOT, "hooks", "session-start.sh");
const SCOPE = "github.com/acme/billing";
const CONFIG = tempDir("kb-claude-");
writeFileSync(join(CONFIG, "settings.json"), JSON.stringify({ autoMemoryEnabled: false }));

/** A seeded store with one old open-work note, and the others that a start must pass over. */
function seeded() {
  const store = tempStore();
  machineConfig(store, { sync: false, recoverPerDay: 0, auditEveryDays: 0 });
  const repo = tempRepo({ remote: "git@github.com:acme/billing.git" });
  const open = { kind: "open-work" as const, scope: SCOPE, body: "Next: ship it." };
  putNote(store, { ...open, id: "old", last_verified: daysAgo(30) });
  putNote(store, { ...open, id: "less-old", last_verified: daysAgo(15) });
  putNote(store, { ...open, id: "fresh", last_verified: daysAgo(13) });
  putNote(store, { ...open, id: "unread", last_verified: daysAgo(90), unconfirmed: true });
  putNote(store, { ...open, id: "elsewhere", scope: "github.com/acme/web", last_verified: daysAgo(90) });
  putNote(store, { id: "rule", scope: SCOPE, last_verified: daysAgo(90) });
  return { store, repo };
}

function start(home: string, cwd: string, o: { source?: string; agent?: string; entrypoint?: string; env?: Record<string, string>; unwritable?: boolean } = {}): string {
  // With `unwritable`, stdout is open for read only, so the write of the output fails.
  const r = Bun.spawnSync(o.unwritable ? ["sh", "-c", 'exec "$0" 1</dev/null', HOOK] : [HOOK], {
    cwd: plain(),
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: undefined, CLAUDE_PROJECT_DIR: undefined, CLAUDE_CONFIG_DIR: CONFIG, CLAUDE_CODE_ENTRYPOINT: o.entrypoint ?? "cli", KB_HOME: home, ...o.env },
    stdin: Buffer.from(JSON.stringify({ session_id: "s", cwd, hook_event_name: "SessionStart", source: o.source ?? "startup", ...(o.agent ? { agent_id: o.agent } : {}) })),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
}

/** The ids that the output asks the agent to check. */
const asked = (out: string) => [...out.matchAll(/^kb: open work (\S+) had no check since /gm)].map((m) => m[1]);

describe("the check of old open work at a session start", () => {
  test("hands out the oldest due note, not again within the wait, then again after it", () => {
    const { store, repo } = seeded();
    const first = start(store.home, repo);
    expect(asked(first)).toEqual(["old"]);
    // The agent can run each command with no question, so the line says what done is.
    expect(first).toContain("Done means its PR merged or closed and no step of Next is left. An open PR, an unmerged branch or a failing check is not done: keep it, or update Next.");
    expect(first).toContain("`kb show old`");
    expect(first).toContain("`kb verify old`");
    // Only --auto lists the trash in `kb status`, with its undo.
    expect(first).toContain("`kb trash --auto old`");
    // The digest line lets the agent add nothing to it, so this asks for a line of its own.
    expect(first).toContain("Then tell the user in a line of its own what you did with this note, and go on with the task.");

    // As if the first start was yesterday.
    const marks = join(store.home, ".state", "open-work-checks.json");
    const handedOut = (days: number) => writeFileSync(marks, JSON.stringify(Object.fromEntries(Object.keys(JSON.parse(readFileSync(marks, "utf8"))).map((id) => [id, daysAgo(days)]))));
    handedOut(1);
    expect(asked(start(store.home, repo))).toEqual(["less-old"]);
    expect(asked(start(store.home, repo, { source: "clear" }))).toEqual([]);

    handedOut(8);
    expect(asked(start(store.home, repo))).toEqual(["old"]);
  });

  // Each quiet start has a twin on the same store that gets the line: the note is due, so only the one difference keeps it quiet.
  for (const [name, options] of [
    ["a headless run", { entrypoint: "sdk-cli" }],
    ["a subagent", { agent: "a1" }],
    ["a resume", { source: "resume" }],
    ["a compaction", { source: "compact" }],
    ["a fork", { source: "fork" }],
    // A helper of kb can keep the entrypoint of the session that started it.
    ["a recovery helper", { env: { KB_RECOVER_RUN: "1" } }],
    ["an audit helper", { env: { KB_AUDIT_RUN: "1" } }],
    ["a T3 Code thread that an agent made over MCP", { entrypoint: "t3-code", env: { T3CODE_THREAD_ID: "mcp:3f9c2a71-8d4e-4b6a-9c1f-5e2d7a0b6c43" } }],
    ["a T3 Code subagent thread", { entrypoint: "t3-code", env: { T3CODE_THREAD_ID: "thread:3f9c2a71-8d4e-4b6a-9c1f-5e2d7a0b6c43" } }],
  ] as const) {
    test(`${name} gets no line and marks no note, which a new start of a person then gets`, () => {
      const { store, repo } = seeded();
      expect(asked(start(store.home, repo, options))).toEqual([]);
      expect(asked(start(store.home, repo))).toEqual(["old"]);
    });
  }

  test("a T3 Code thread that the user starts gets the line", () => {
    const { store, repo } = seeded();
    expect(asked(start(store.home, repo, { entrypoint: "t3-code", env: { T3CODE_THREAD_ID: "3f9c2a71-8d4e-4b6a-9c1f-5e2d7a0b6c43" } }))).toEqual(["old"]);
  });

  test("a start whose output cannot be written leaves its note due", () => {
    const { store, repo } = seeded();
    start(store.home, repo, { unwritable: true });
    expect(asked(start(store.home, repo))).toEqual(["old"]);
  });

  test("a line with no room in the output leaves its note due", () => {
    const { store } = seeded();
    expect(handOutCheck(store, SCOPE, 100)).toBeNull();
    expect(handOutCheck(store, SCOPE, 9000)?.line).toStartWith("kb: open work old ");
  });

  test("two starts that overlap never get the same note", () => {
    const { store } = seeded();
    const first = handOutCheck(store, SCOPE, 9000)!;
    expect(handOutCheck(store, SCOPE, 9000)).toBeNull();
    first.settle(true);
    expect(handOutCheck(store, SCOPE, 9000)?.line).toStartWith("kb: open work less-old ");
  });
});
