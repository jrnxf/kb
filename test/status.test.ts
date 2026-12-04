import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { logEvent, readLog } from "../cli/log.ts";
import { compactedSessions, forgetUnsaved, recordCompacted, recordUnsaved } from "../cli/session.ts";
import { type Item, digestLine, renderStatus } from "../hooks/status.ts";
import { ROOT, kb, plain, putNote, tempDir, tempStore } from "./helpers.ts";

const HOOK = join(ROOT, "hooks", "session-start.sh");

// A Claude Code config folder with auto memory off, so the settings of the developer never reach a test.
const QUIET = tempDir("kb-claude-");
writeFileSync(join(QUIET, "settings.json"), JSON.stringify({ autoMemoryEnabled: false }));
const env = { CLAUDE_CONFIG_DIR: QUIET };

const wait = (what: string, command: string): Item => ({ kind: "test", part: "wait", what, command });
const did = (what: string, command: string): Item => ({ kind: "test", part: "did", what, command });

describe("the digest line", () => {
  test("is one line for any number of items, and it asks the agent for no sentence of its own", () => {
    const items = [wait("a", "run-alpha"), wait("b", "run-beta"), did("c", "run-gamma")];
    const line = digestLine(items)!;
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toBe("kb: did 1 thing by itself, 2 things wait for you (kb status). You may pass this one line on to the user, and nothing more.");
    expect(line).not.toContain("Tell the user");
    // Neither the commands nor the sentences of the items reach the agent.
    for (const item of items) expect(line).not.toContain(item.command);
  });

  test("leaves out the waiting part when it already showed today, and is null when nothing is left", () => {
    expect(digestLine([wait("a", "run-alpha"), did("c", "run-gamma")], false)).toBe("kb: did 1 thing by itself (kb status). You may pass this one line on to the user, and nothing more.");
    expect(digestLine([wait("a", "run-alpha")], false)).toBeNull();
    expect(digestLine([])).toBeNull();
  });
});

describe("kb status", () => {
  test("lists what waits with the one command each, and what kb did with the command that takes it back", () => {
    const text = renderStatus([wait("A session ended with no save.", "/kb:recover"), did("Recovered 1 note.", "kb trash a-note")], "2026-01-05T09:00:00Z");
    expect(text).toBe(["Waiting for you (1)", "- A session ended with no save.", "  do it: /kb:recover", "", "Done by kb since the session start at 2026-01-05T09:00:00Z (1)", "- Recovered 1 note.", "  take it back: kb trash a-note"].join("\n"));
  });

  test("says that nothing waits, in a store with nothing to do", () => {
    const store = tempStore();
    putNote(store, { id: "g", last_verified: new Date().toISOString() });
    const r = kb(store, ["status"], { env });
    expect(r).toMatchObject({ code: 0, stdout: "Nothing waits for you.\n\nkb has no earlier session start to count from.\n" });
    expect(kb(store, ["status", "extra"]).stderr).toContain("usage: kb status");
  });

  test("lists a recovery that ran since the last session start, and --json has the same items", () => {
    const store = tempStore();
    putNote(store, { id: "g", last_verified: new Date().toISOString() });
    logEvent(store, { ev: "start", session: "s0", scope: "global", source: "startup" } as never, new Date(Date.now() - 60_000));
    logEvent(store, { ev: "recover", notes: ["a-note", "b-note"], by: "s1" });
    expect(kb(store, ["status"], { env }).stdout).toContain("- Recovered 2 notes from 1 earlier session.\n  take it back: kb trash a-note b-note\n");
    const { since, items } = kb(store, ["status", "--json"], { env }).json;
    expect(since).toEqual(expect.any(String));
    expect(items).toEqual([{ kind: "recovered", part: "did", what: "Recovered 2 notes from 1 earlier session.", command: "kb trash a-note b-note" }]);
  });

  test("counts from the start that the digest line of the asking session counted from, whatever other tabs do", () => {
    const store = tempStore();
    putNote(store, { id: "g", last_verified: new Date().toISOString() });
    const start = (session: string, source: string, extra: Record<string, unknown> = {}) => {
      const r = Bun.spawnSync([HOOK], {
        cwd: plain(),
        env: { ...process.env, ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: undefined, CLAUDE_PROJECT_DIR: undefined, CLAUDE_CODE_ENTRYPOINT: "cli", KB_HOME: store.home, ...extra },
        stdin: Buffer.from(JSON.stringify({ session_id: session, transcript_path: "/home/user/s.jsonl", cwd: plain(), hook_event_name: "SessionStart", source })),
      });
      expect(r.exitCode).toBe(0);
      return r.stdout.toString();
    };
    start("x", "startup");
    logEvent(store, { ev: "recover", notes: ["a-note"], session: "x" });
    // Neither a headless run nor a subagent is a start of the user, so neither hides the recovery.
    start("h", "startup", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
    expect(start("b", "startup")).toContain("kb: did 1 thing by itself");
    // A second tab starts, then b clears. The clear counts from the second tab, as its line says.
    // The log keeps whole seconds, so the second tab starts in a later second than the first recovery.
    Bun.sleepSync(1100);
    start("c", "startup");
    logEvent(store, { ev: "recover", notes: ["c-note"], session: "c" });
    expect(start("b", "clear")).toContain("kb: did 1 thing by itself");
    start("d", "startup");
    const { since, items } = kb(store, ["status", "--json", "--session", "b"], { env }).json;
    const clear = readLog(store, { session: "b", ev: "start" }).at(-1);
    expect(clear).toMatchObject({ source: "clear", since });
    expect(since).toBe(readLog(store, { session: "c", ev: "start" })[0]!.t);
    expect(items).toEqual([{ kind: "recovered", part: "did", what: "Recovered 1 note from 1 earlier session.", command: "kb trash c-note" }]);
  }, 20_000);
});

describe("a compacted session", () => {
  test("that ended with no save waits once, as an unsaved session, and forgetting it drops both records", () => {
    const store = tempStore();
    const dir = tempDir("kb-dir-");
    recordCompacted(store, "c", dir);
    expect(compactedSessions(store).map((entry) => entry.session)).toEqual(["c"]);
    recordUnsaved(store, { session: "c", transcript: join(dir, "c.jsonl"), cwd: dir, ended: new Date().toISOString() });
    expect(compactedSessions(store)).toEqual([]);
    forgetUnsaved(store, "c", "user");
    expect(compactedSessions(store)).toEqual([]);
  });
});
