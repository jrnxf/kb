import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { logEvent, logEnd, readSpanChecked } from "../cli/log.ts";
import { compactedSessions, forgetUnsaved, markSaved, recordCompacted, recordUnsaved, reopenSession, unsave } from "../cli/session.ts";
import { openWindow, settle, windowOf } from "../cli/window.ts";
import { type Item, digestLine, renderStatus } from "../hooks/status.ts";
import { ROOT, kb, machineConfig, plain, putNote, tempDir, tempRepo, tempStore } from "./helpers.ts";

const HOOK = join(ROOT, "hooks", "session-start.sh");

// A Claude Code config folder with auto memory off, so the settings of the developer never reach a test.
const QUIET = tempDir("kb-claude-");
writeFileSync(join(QUIET, "settings.json"), JSON.stringify({ autoMemoryEnabled: false }));
const env = { CLAUDE_CONFIG_DIR: QUIET };

/** A transcript that is long enough to be worth a recovery: a short one is forgotten by the first start that measures it. */
function longTranscript(path: string): void {
  const turn = (type: string, text: string) => JSON.stringify({ type, message: { content: [{ type: "text", text }] } });
  writeFileSync(path, Array.from({ length: 3 }, (_, i) => [turn("user", `prompt ${i} ${"word ".repeat(300)}`), turn("assistant", "answer")]).flat().join("\n"));
}

const wait = (what: string, command: string): Item => ({ kind: "test", part: "wait", what, command });
const did = (what: string, command: string): Item => ({ kind: "test", part: "did", what, command });

describe("the digest line", () => {
  test("is one line for any number of items, and it asks the agent for no sentence of its own", () => {
    const items = [wait("a", "run-alpha"), wait("b", "run-beta"), did("c", "run-gamma")];
    const line = digestLine(items)!;
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toBe("kb: did 1 thing by itself, 2 things wait for you (kb status). You may pass this one line on to the user, and add nothing to it.");
    expect(line).not.toContain("Tell the user");
    // Neither the commands nor the sentences of the items reach the agent.
    for (const item of items) expect(line).not.toContain(item.command);
  });

  test("leaves out the waiting part when it already showed today, and is null when nothing is left", () => {
    expect(digestLine([wait("a", "run-alpha"), did("c", "run-gamma")], false)).toBe("kb: did 1 thing by itself (kb status). You may pass this one line on to the user, and add nothing to it.");
    expect(digestLine([wait("a", "run-alpha")], false)).toBeNull();
    // A recovery says how many notes it saved, from how many sessions, and no command.
    const recovered = (notes: number): Item => ({ kind: "recover", part: "did", what: "Recovered.", command: "kb trash --recovered-from s1", notes });
    expect(digestLine([recovered(2), recovered(1), did("c", "run-gamma")], false)).toBe("kb: recovered 3 notes from 2 past sessions, did 1 thing by itself (kb status). You may pass this one line on to the user, and add nothing to it.");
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
});

// The digest line of a session start: the part that kb did, once per window, and the part that waits, once per day.
describe("the digest of a session start", () => {
  const DID = "did 1 thing by itself";
  const WAIT = "1 thing waits for you";
  const ON = tempDir("kb-claude-"); // a config folder with auto memory on: one waiting item
  const act = (store: ReturnType<typeof tempStore>, what = "Fixed a thing.") => logEvent(store, { ev: "did", kind: "test", what, command: `kb undo-test ${what.length}` });
  const spawn = (store: ReturnType<typeof tempStore>, cwd: string, session: string, source: string, extra: Record<string, unknown>, vars: Record<string, string | undefined>) =>
    Bun.spawn([HOOK], {
      cwd: plain(),
      env: { ...process.env, ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: undefined, CLAUDE_PROJECT_DIR: undefined, CLAUDE_CODE_ENTRYPOINT: "cli", KB_HOME: store.home, ...vars },
      stdin: Buffer.from(JSON.stringify({ session_id: session, transcript_path: "/home/user/s.jsonl", cwd, hook_event_name: "SessionStart", source, ...extra })),
      stdout: "pipe",
    });
  const start = async (store: ReturnType<typeof tempStore>, cwd: string, session: string, source = "startup", extra: Record<string, unknown> = {}, vars: Record<string, string | undefined> = {}) => {
    const run = spawn(store, cwd, session, source, extra, vars);
    const out = await new Response(run.stdout).text();
    expect(await run.exited).toBe(0);
    return out;
  };

  test("an action is counted by one start: starts that run together, an action in the second of a start, and a subagent in between", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    await start(store, dir, "first");
    // The action comes in the same second as the start before it.
    act(store);
    const together = await Promise.all(Array.from({ length: 8 }, (_, i) => start(store, dir, `s${i}`)));
    expect(together.filter((out) => out.includes(DID))).toHaveLength(1);
    expect(await start(store, dir, "later")).not.toContain("(kb status)");

    // A subagent and a headless run are no start of the user: the next start still counts the action.
    act(store, "Fixed another thing.");
    expect(await start(store, dir, "sub", "startup", { agent_id: "a1" })).not.toContain("(kb status)");
    expect(await start(store, dir, "h", "startup", {}, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).not.toContain("(kb status)");
    expect(await start(store, dir, "next", "clear")).toContain(DID);
    // A resume, a compaction and a fork leave the window alone too.
    act(store, "Fixed a third thing.");
    for (const source of ["resume", "compact", "fork"]) expect(await start(store, dir, "next", source)).not.toContain("(kb status)");
    expect(await start(store, dir, "last")).toContain(DID);
  }, 30_000);

  test("a start in another checkout does not use up the window of this one", async () => {
    const store = tempStore();
    const [one, two] = [tempDir("kb-plain-"), tempDir("kb-plain-")];
    await start(store, one, "a1");
    await start(store, two, "a2");
    act(store);
    // Each checkout counts its own window. The action shows once in each, and once only.
    expect(await start(store, two, "b2")).toContain(DID);
    expect(await start(store, one, "b1")).toContain(DID);
    expect(await start(store, two, "c2")).not.toContain("(kb status)");
    expect(await start(store, one, "c1")).not.toContain("(kb status)");
  }, 30_000);

  test("kb status lists what the digest counted: the window of the session, or the newest one of the checkout", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    await start(store, dir, "a");
    act(store, "First thing.");
    await start(store, dir, "b");
    act(store, "Second thing.");
    await start(store, dir, "c");
    act(store, "Third thing.");
    const status = (args: string[] = []) => kb(store, ["status", "--json", ...args], { cwd: dir, env }).json;
    // The session lists its own window, whatever ran after it.
    expect(status(["--session", "b"]).items.map((item: Item) => item.what)).toEqual(["First thing."]);
    expect(status(["--session", "c"]).items.map((item: Item) => item.what)).toEqual(["Second thing."]);
    // With no session, the newest window of the checkout. The third thing is in no window yet.
    expect(status().items.map((item: Item) => item.what)).toEqual(["Second thing."]);
    expect(status(["--session", "b"]).since).toEqual(expect.any(String));
    // The session started in this checkout. For another checkout it lists the newest window of that one.
    const other = tempDir("kb-plain-");
    await start(store, other, "o1");
    act(store, "Fourth thing.");
    await start(store, other, "o2");
    expect(status(["--session", "b", "--repo", other]).items.map((item: Item) => item.what)).toEqual(["Fourth thing."]);
    // The command is whole: no item shows a cut command.
    expect(kb(store, ["status"], { cwd: dir, env }).stdout).not.toContain("...");
  }, 30_000);

  test("a recovery that wrote into an existing note is not an action that kb did, and no command moves a note to the trash", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    const ended = "2026-01-05T10:00:00Z";
    const transcript = join(dir, "lost.jsonl");
    longTranscript(transcript);
    recordUnsaved(store, { session: "lost", transcript, cwd: dir, ended, reason: "other", scope: "global", root: dir });
    putNote(store, { id: "lost", last_verified: "2020-01-01T00:00:00Z" });
    await start(store, dir, "first");
    const vars = { KB_SESSION: "now" };
    expect(kb(store, ["add", "--json", "--as-of", ended, "--recovered-from", "lost"], { stdin: JSON.stringify({ id: "lost", body: "with the fact of the old session" }), cwd: dir, env: vars }).json.status).toBe("updated");
    expect(kb(store, ["saved", "lost", "--ended", ended], { cwd: dir, env: vars }).code).toBe(0);
    const next = await start(store, dir, "second");
    expect(next).not.toContain("did ");
    const text = kb(store, ["status"], { cwd: dir, env }).stdout;
    expect(text).not.toContain("kb trash");
    expect(text).not.toContain("...");
    expect(text).toContain("kb did nothing by itself");
  }, 30_000);

  test("a link to a directory is the same checkout: the waiting part comes once per day", async () => {
    const store = tempStore();
    const real = tempDir("kb-plain-");
    const link = join(tempDir("kb-link-"), "link");
    symlinkSync(real, link);
    const vars = { CLAUDE_CONFIG_DIR: ON };
    expect(await start(store, link, "a", "startup", {}, vars)).toContain(WAIT);
    expect(await start(store, real, "b", "startup", {}, vars)).not.toContain("(kb status)");
    expect(await start(store, link, "c", "startup", {}, vars)).not.toContain("(kb status)");
  }, 30_000);

  test("the hook and kb status read one fact: a project setting, the environment, and no store", async () => {
    const store = tempStore();
    const repo = tempRepo();
    mkdirSync(join(repo, "src"));
    mkdirSync(join(repo, ".claude"));
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ autoMemoryEnabled: true }));
    // The user's own settings turn it off. The project's settings turn it back on, in a subfolder as well.
    const sub = join(repo, "src");
    expect(await start(store, sub, "a")).toContain(WAIT);
    const text = kb(store, ["status"], { cwd: sub, env }).stdout;
    expect(text).not.toContain("Nothing waits for you");
    expect(text).toContain('in the .claude/settings.json of this project');
    expect(text).not.toContain("~/.claude/settings.json");
    // The environment wins over every file, and the remedy says so.
    const forced = kb(store, ["status"], { cwd: repo, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } }).stdout;
    expect(forced).toContain("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1");

    // Before the store exists, the hook and the command still agree.
    const none = join(tempDir("kb-none-"), "store");
    const vars = { KB_HOME: none, CLAUDE_CONFIG_DIR: ON };
    const out = await start(store, plain(), "b", "startup", {}, vars);
    expect(out).toContain(WAIT);
    expect(kb(none, ["status"], { env: { CLAUDE_CONFIG_DIR: ON } }).stdout).toContain("auto memory is on");
  }, 30_000);

  test("a lock that another start holds does not cost a slow start its output: it prints its notes, and a later start counts the action", async () => {
    const vars = { CLAUDE_CONFIG_DIR: ON };
    // Every git call takes 0.45 s, as on a slow disk. A start that waits for the lock as if it had the whole 5 s would be killed (hooks.json) with nothing printed.
    const shim = tempDir("kb-shim-");
    const git = join(shim, "git");
    writeFileSync(git, `#!/bin/sh\nsleep 0.45\nexec ${Bun.which("git")} "$@"\n`);
    chmodSync(git, 0o755);
    const slow = { ...vars, PATH: `${shim}:${process.env.PATH}` };
    const setup = async () => {
      const store = tempStore();
      const repo = tempRepo();
      // The first start has no waiting item, so it leaves the line of the day for the slow one.
      await start(store, repo, "first");
      act(store);
      return { store, repo };
    };
    const timed = async (store: ReturnType<typeof tempStore>, repo: string) => {
      const began = performance.now();
      const out = await start(store, repo, "slow", "startup", {}, slow);
      return { out, ms: performance.now() - began };
    };
    // The same slow start with no lock is the baseline: the shim alone uses most of the hook time.
    const free = await setup();
    const baseline = await timed(free.store, free.repo);
    const { store, repo } = await setup();
    const lock = join(store.home, ".state", "digest-lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${process.pid} another-start`);
    const held = await timed(store, repo);
    // The wait for the lock fits in the hook time that is left, so it adds far less than a fixed 2 s wait.
    expect(held.ms - baseline.ms).toBeLessThan(1000);
    expect(held.out).toContain(WAIT);
    expect(held.out).not.toContain(DID);
    rmSync(lock, { recursive: true });
    // The action was not counted by that start, so the next one does.
    expect(await start(store, repo, "next")).toContain(DID);
  }, 60_000);

  test("a window is final once its start has printed it: a start that died before gives it back, and a start that printed does not", async () => {
    const store = tempStore();
    const key = "/work/project";
    const things = (window: ReturnType<typeof openWindow>) => window!.stretches.flatMap(({ from, to }) => readSpanChecked(store, from, to, "did").events.map((event) => (event.ev === "did" ? event.what : "")));
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    openWindow(store, key, "a");
    act(store, "One.");
    // This start saved its window and died before its output: nobody saw the action.
    const lost = openWindow(store, key, "b", { pid: gone.pid });
    expect(things(lost)).toEqual(["One."]);
    act(store, "Two.");
    const next = openWindow(store, key, "c");
    expect(things(next)).toEqual(["One.", "Two."]);
    expect(next!.since).toBe(lost!.since);
    settle(store, key, next!, true, 500);
    act(store, "Three.");
    // A start that printed its window keeps it: no later window counts it again.
    const after = openWindow(store, key, "d");
    expect(things(after)).toEqual(["Three."]);
    // A start that could not print what it counted gives it back.
    settle(store, key, after!, false, 500);
    act(store, "Four.");
    expect(things(openWindow(store, key, "e"))).toEqual(["Three.", "Four."]);
  });

  test("a log that was cut starts the window at the start of the file, and says that older history is not available", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    await start(store, dir, "a");
    act(store, "One.");
    act(store, "Two.");
    await start(store, dir, "b");
    // The log is cut and written again, so the saved place is past its end.
    const file = join(store.home, ".state", "log", readdirSync(join(store.home, ".state", "log"))[0]!);
    writeFileSync(file, "");
    act(store, "Three.");
    const out = await start(store, dir, "c");
    expect(out).toContain(DID);
    const status = kb(store, ["status", "--session", "c"], { cwd: dir, env });
    expect(status.stdout).toContain("- Three.");
    expect(status.stdout).toContain("Older history is not available");
  }, 30_000);

  test("a window that expired is said to be gone, and keys of old checkouts are removed", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    await start(store, dir, "a");
    act(store, "First thing.");
    await start(store, dir, "b");
    act(store, "Second thing.");
    await start(store, dir, "c");
    // The session b is eight days old. The newest window of the checkout is not its window.
    const path = join(store.home, ".state", "digest-windows.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    state.sessions.b.window.at = new Date(Date.now() - 8 * 86_400_000).toISOString();
    writeFileSync(path, JSON.stringify(state));
    const r = kb(store, ["status", "--session", "b"], { cwd: dir, env });
    expect(r.stdout).toContain("expired");
    expect(r.stdout).not.toContain("Second thing.");
    expect(kb(store, ["status", "--session", "c"], { cwd: dir, env }).stdout).toContain("Second thing.");

    // Checkout keys that nobody used for 40 days are removed by the next start of any checkout.
    const t0 = new Date(Date.now() - 100 * 86_400_000);
    for (let i = 0; i < 50; i++) openWindow(store, `/old/${i}`, `s${i}`, { now: t0 });
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")).checkouts).length).toBeGreaterThan(50);
    openWindow(store, "/new", "n", { now: new Date(t0.getTime() + 41 * 86_400_000) });
    const kept = Object.keys(JSON.parse(readFileSync(path, "utf8")).checkouts);
    expect(kept).toContain("/new");
    expect(kept.filter((key) => key.startsWith("/old/"))).toEqual([]);
    expect(windowOf(store, "/old/1", "s1", new Date(t0.getTime() + 41 * 86_400_000))).toEqual({ window: null, expired: false });
  }, 30_000);

  test("a long sync error is cut, so the digest fits, and the day is claimed only for a digest that is in the output", async () => {
    const store = tempStore();
    putNote(store, { id: "g", last_verified: new Date().toISOString() });
    writeFileSync(store.syncErrorPath(), `${"x".repeat(10_300)}\n`);
    const vars = { CLAUDE_CONFIG_DIR: ON };
    const out = await start(store, plain(), "a", "startup", {}, vars);
    expect(out.length).toBeLessThan(10_000);
    expect(out).toContain("kb sync did not finish");
    expect(out).toContain(WAIT);
    // It was in the output, so the day is used up.
    expect(await start(store, plain(), "b", "startup", {}, vars)).not.toContain(WAIT);
  }, 30_000);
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
  test("is dropped when a save covers it, so a later end and a reopen do not bring the warning back", () => {
    const store = tempStore();
    const dir = tempDir("kb-dir-");
    recordCompacted(store, "c", dir);
    markSaved(store, "c");
    expect(compactedSessions(store)).toEqual([]);
    // The session works on, so its save no longer holds. It ends with no save, and the user reopens it.
    recordUnsaved(store, { session: "c", transcript: join(dir, "c.jsonl"), cwd: dir, ended: new Date().toISOString() });
    unsave(store, "c");
    reopenSession(store, "c");
    expect(compactedSessions(store)).toEqual([]);
  });

  test("ages out after a week in the reader, so two calls of kb status agree, and a session with two marks counts once", () => {
    const store = tempStore();
    // The unsaved kind lists sessions only while the recovery by itself is off.
    machineConfig(store, { recoverPerDay: 0 });
    const dir = tempRepo();
    recordCompacted(store, "old", dir);
    const eight = new Date(Date.now() - 8 * 86_400_000);
    utimesSync(store.statePath("compacted-old.json"), eight, eight);
    const items = () => kb(store, ["status", "--json"], { cwd: dir, env }).json.items.filter((item: Item) => item.kind === "compacted" || item.kind === "unsaved");
    expect(items()).toEqual([]);
    expect(items()).toEqual([]);

    // A session that has both marks is one item, in one kind.
    const transcript = join(dir, "both.jsonl");
    longTranscript(transcript);
    recordCompacted(store, "both", dir);
    recordUnsaved(store, { session: "both", transcript, cwd: dir, ended: new Date().toISOString() });
    expect(items().map((item: Item) => item.kind)).toEqual(["unsaved"]);
  });
});
