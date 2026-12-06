import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { judgments, readLog, summarize } from "../cli/log.ts";
import { CLAIM_MS, loadedNotes, readAttempts, readClaim, readLedger, recordRecoveryVerdicts, takeClaim, undoRecovery } from "../cli/recovery.ts";
import { allUnsaved, recordUnsaved, recordWorth, unsavedSession } from "../cli/session.ts";
import type { Store } from "../cli/store.ts";
import { RUN_FOLDERS, RUN_MARK, sweepFolders, trackFolder } from "../cli/temp.ts";
import { LOG, MAX_TURNS, recoverArgs, runRecovery, wanted } from "../hooks/recover-run.ts";
import { ROOT, kb, logAt, machineConfig, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

const FAKE = join(ROOT, "test", "fixtures", "fake-recover-agent.sh");
const HOOK = join(ROOT, "hooks", "session-start.ts");

/** A session that ended with no save, long enough to be worth a recovery. */
function lost(store: Store, session: string, cwd: string, ended: string, scope: string | null = "global"): void {
  const transcript = join(tempDir("kb-transcript-"), `${session}.jsonl`);
  const turn = (type: string, text: string) => JSON.stringify({ type, message: { role: type, content: [{ type: "text", text }] } });
  writeFileSync(transcript, Array.from({ length: 3 }, (_, i) => [turn("user", `prompt ${i} ${"word ".repeat(300)}`), turn("assistant", "answer")]).flat().join("\n"));
  recordUnsaved(store, { session, transcript, cwd, ended, reason: "clear", scope, root: cwd });
}

const unsaved = (store: Store) => allUnsaved(store).map((mark) => mark.session).sort();
/** The attempts of the mark that the session has now. */
const attemptsOf = (store: Store, session: string) => readAttempts(store, unsavedSession(store, session)!);

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = { agent: process.env.KB_RECOVER_AGENT, mode: process.env.FAKE_RECOVER, id: process.env.FAKE_ID, rules: process.env.FAKE_RULES };
  process.env.KB_RECOVER_AGENT = FAKE;
});
afterEach(() => {
  const put = (key: string, value: string | undefined) => (value === undefined ? delete process.env[key] : (process.env[key] = value));
  put("KB_RECOVER_AGENT", saved.agent);
  put("FAKE_RECOVER", saved.mode);
  put("FAKE_ID", saved.id);
  put("FAKE_RULES", saved.rules);
});

describe("the automatic recovery", () => {
  // A run that fails on quota must not try again at every start, and must never mark the session saved.
  test("stops after 2 failed runs, keeps the session unsaved, and names the error in kb status", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    process.env.FAKE_RECOVER = "fail";
    for (const attempt of [1, 2]) {
      const [done] = await runRecovery(store, { cwd: dir, by: "now" });
      expect(done).toMatchObject({ session: "s1", saved: false, notes: 0, error: "API Error: the usage limit is reached" });
      expect(attemptsOf(store, "s1")).toMatchObject({ attempts: attempt, error: "API Error: the usage limit is reached" });
    }
    expect(await runRecovery(store, { cwd: dir, by: "now" })).toEqual([]);
    expect(wanted(store, "now")).toBe(false);
    expect(unsaved(store)).toEqual(["s1"]);
    expect(readLog(store).some((e) => e.ev === "did" || e.ev === "recover")).toBe(false);
    const items = kb(store, ["status", "--json"], { cwd: dir }).json.items;
    expect(items).toContainEqual({ kind: "recover-failed", part: "wait", what: "kb could not recover 1 past session by itself: API Error: the usage limit is reached", command: "/kb:recover all" });
    expect(items.some((item: { command: string }) => item.command === "/kb:recover")).toBe(false);
  });

  // An answer that says nothing of a failure is not an answer that the save is done.
  test("an answer with no failed field keeps the session unsaved and counts as a failed run", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    process.env.FAKE_RECOVER = "partial";
    const [done] = await runRecovery(store, { cwd: dir, by: "now" });
    expect(done).toMatchObject({ session: "s1", saved: false });
    expect(done?.error).toContain("no report, rules or failed field");
    expect(unsaved(store)).toEqual(["s1"]);
    expect(attemptsOf(store, "s1")).toMatchObject({ attempts: 1 });
  });

  // A recovery takes the mark of the session aside while it marks it saved. A process that dies in that step must not lose the mark.
  test("a mark that a dead recovery took aside is unsaved again", () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    const dead = Bun.spawnSync(["true"]).pid;
    const mark = store.statePath("unsaved-s1.json");
    const aside = store.statePath(`settling-s1-${dead}-abcd1234.json`);
    writeFileSync(aside, readFileSync(mark));
    rmSync(mark);
    expect(unsaved(store)).toEqual(["s1"]);
    expect(existsSync(aside)).toBe(false);
    expect(existsSync(mark)).toBe(true);
  });

  // A live recovery holds the mark aside for a moment, and a rename keeps the old age of the mark.
  test("a mark that a live recovery holds aside is not pruned by its age, and ages as a mark once it is back", () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    recordWorth(store, "s1");
    const mark = store.statePath("unsaved-s1.json");
    const held = store.statePath(`settling-s1-${process.pid}-abcd1234.json`);
    renameSync(mark, held);
    const old = new Date(Date.now() - 8 * 86_400_000);
    utimesSync(held, old, old);
    expect(unsaved(store)).toEqual([]);
    expect(existsSync(held)).toBe(true);
    // Its owner is gone: the mark comes back, and a mark that is worth a recovery stays.
    renameSync(held, store.statePath(`settling-s1-${Bun.spawnSync(["true"]).pid}-abcd1234.json`));
    expect(unsaved(store)).toEqual(["s1"]);
  });

  const runs = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // Each end of a session is a new mark with a new conversation. The failures of an older mark say nothing of it.
  test("the failed attempts of an older mark of a session do not use up the attempts of its newer mark", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    // Two failed runs read the mark that the session had before it was resumed.
    mkdirSync(store.statePath("recover-attempts"), { recursive: true });
    writeFileSync(store.statePath("recover-attempts/s1.json"), JSON.stringify({ attempts: 2, ended: "2026-01-04T10:00:00Z", error: "API Error: the usage limit is reached" }));
    process.env.FAKE_RECOVER = "save";
    expect(await runRecovery(store, { cwd: dir, by: "now" })).toEqual([expect.objectContaining({ session: "s1", saved: true })]);
  });

  // A runner can die at any point while its helper works. A second helper for the same session would
  // write the same notes twice, and no runner may signal a process that it did not start.
  test("the claim of a runner that died blocks a second helper until it is stale, and no later runner signals its helper", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    const pids = join(tempDir(), "pids");
    // The runner that dies is in another timezone: the claim must not depend on it.
    const env = { ...process.env, TZ: "Pacific/Auckland", KB_HOME: store.home, KB_RECOVER_AGENT: FAKE, FAKE_RECOVER: "sleep", FAKE_PIDS: pids, FAKE_SLEEP: "20" };
    const runner = Bun.spawn([process.execPath, join(ROOT, "hooks", "recover-run.ts"), "--cwd", dir], { env, stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 400 && !existsSync(pids); i++) await Bun.sleep(25);
    runner.kill("SIGKILL");
    await runner.exited;
    const agent = Number(readFileSync(pids, "utf8").trim());
    try {
      expect(runs(agent)).toBe(true);
      expect(readClaim(store, "s1")).toMatchObject({ session: "s1" });
      // The dead runner left its folder with the conversation. Its helper still runs in it.
      const left = readFileSync(`${pids}.cwd`, "utf8").trim();
      expect(existsSync(join(left, "conversation.md"))).toBe(true);
      process.env.FAKE_RECOVER = "save";
      // Past the 10 minutes of a run, the claim still blocks, and the helper runs on.
      for (const minutes of [0, 11]) expect(await runRecovery(store, { cwd: dir, by: "now", clock: () => new Date(Date.now() + minutes * 60_000) })).toEqual([]);
      expect(runs(agent)).toBe(true);
      // A stale claim is taken over. The old helper ends by its own limits, not by this runner.
      const [done] = await runRecovery(store, { cwd: dir, by: "now", clock: () => new Date(Date.now() + CLAIM_MS + 60_000) });
      expect(done).toMatchObject({ session: "s1", saved: true });
      expect(runs(agent)).toBe(true);
      expect(readClaim(store, "s1")).toBeNull();
      // The takeover says nothing of the old helper: its folder stays while it runs.
      expect(existsSync(join(left, "conversation.md"))).toBe(true);
      process.kill(agent, "SIGKILL");
      for (let i = 0; i < 200 && runs(agent); i++) await Bun.sleep(25);
      await runRecovery(store, { cwd: dir, by: "now" });
      expect(existsSync(left)).toBe(false);
    } finally {
      try {
        process.kill(agent, "SIGKILL");
      } catch {
        // ended
      }
      delete process.env.FAKE_PIDS;
      delete process.env.FAKE_SLEEP;
    }
  }, 30_000);

  // A record is a file. A later run removes a folder by the path in it, so a wrong path must remove nothing.
  test("a later run removes only a real folder of a run in the temp folder, and follows no link out of it", () => {
    const store = tempStore();
    const base = tempDir();
    const system = join(base, "tmp");
    const outside = join(base, "kb-recover-outside");
    const kept = join(system, "kept");
    const nested = join(kept, "kb-recover-nested");
    const link = join(system, "kb-recover-link");
    const mine = join(system, "kb-recover-mine");
    for (const dir of [outside, nested, mine]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(kept, "file"), "text");
    symlinkSync(kept, link);
    symlinkSync(kept, join(mine, "out"));
    // Each folder holds the nonce of its record, so only the path of the record can save it.
    for (const dir of [outside, nested, kept, mine]) writeFileSync(join(dir, RUN_MARK), "n");
    const dead = Bun.spawnSync(["true"]).pid;
    mkdirSync(store.statePath(RUN_FOLDERS), { recursive: true });
    for (const [i, dir] of [outside, nested, kept, link, `${mine}/../kept`, mine].entries()) {
      writeFileSync(store.statePath(`${RUN_FOLDERS}/${i}.json`), JSON.stringify({ dir, nonce: "n", group: dead }));
    }
    const before = process.env.TMPDIR;
    process.env.TMPDIR = system;
    try {
      sweepFolders(store);
    } finally {
      before === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = before);
    }
    for (const path of [outside, nested, link, join(kept, "file")]) expect(existsSync(path), path).toBe(true);
    expect(existsSync(mine)).toBe(false);
  });

  // A path on a record can name a folder that another run made since, which may still work in it.
  test("a record removes only the folder that holds the nonce of its run", () => {
    const store = tempStore();
    const system = tempDir();
    const before = process.env.TMPDIR;
    process.env.TMPDIR = system;
    try {
      const live = join(realpathSync(system), "kb-audit-global-live");
      mkdirSync(live);
      trackFolder(store, live);
      writeFileSync(store.statePath(`${RUN_FOLDERS}/stale.json`), JSON.stringify({ dir: live, nonce: "of another run", group: Bun.spawnSync(["true"]).pid }));
      sweepFolders(store);
      expect(existsSync(live)).toBe(true);
    } finally {
      before === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = before);
    }
  });

  // A write of a record that crashed leaves a file that no sweep reads as a record.
  test("a later run removes the old file of a record write that crashed, and not a new one", () => {
    const store = tempStore();
    mkdirSync(store.statePath(RUN_FOLDERS), { recursive: true });
    const [old, fresh] = ["1-aaaa", "2-bbbb"].map((end) => store.statePath(`${RUN_FOLDERS}/kb-audit-x.json.tmp-${end}`));
    for (const path of [old!, fresh!]) writeFileSync(path, "{");
    const hoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(old!, hoursAgo, hoursAgo);
    sweepFolders(store);
    expect(existsSync(old!)).toBe(false);
    expect(existsSync(fresh!)).toBe(true);
  });

  // A helper that hangs must not hold its session, or the runner, for ever.
  test("the runner ends its own helper after the time of a run, and the helper has a turn limit", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    const pids = join(tempDir(), "pids");
    Object.assign(process.env, { FAKE_RECOVER: "sleep", FAKE_PIDS: pids, FAKE_SLEEP: "20" });
    try {
      const [done] = await runRecovery(store, { cwd: dir, by: "now", runMs: 500 });
      expect(done).toMatchObject({ session: "s1", saved: false, error: expect.stringContaining("the run was stopped after") });
      expect(runs(Number(readFileSync(pids, "utf8").trim()))).toBe(false);
      expect(readClaim(store, "s1")).toBeNull();
      expect(attemptsOf(store, "s1")).toMatchObject({ attempts: 1 });
    } finally {
      delete process.env.FAKE_PIDS;
      delete process.env.FAKE_SLEEP;
    }
    const args = recoverArgs("the prompt", dir);
    expect(args[args.indexOf("--max-turns") + 1]).toBe(String(MAX_TURNS));
  }, 30_000);

  // A process that the helper started would go on after the helper, and the folder of the run would stay.
  test("the time limit and a stop of the runner end the processes that the helper started too", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    const started: number[] = [];
    const child = (pids: string) => {
      const pid = Number(readFileSync(`${pids}.child`, "utf8").trim());
      started.push(pid);
      return pid;
    };
    const ended = async (pid: number) => {
      for (let i = 0; i < 200 && runs(pid); i++) await Bun.sleep(25);
      return !runs(pid);
    };
    const limit = join(tempDir(), "pids");
    const stop = join(tempDir(), "pids");
    Object.assign(process.env, { FAKE_RECOVER: "fork", FAKE_PIDS: limit, FAKE_SLEEP: "20" });
    try {
      await runRecovery(store, { cwd: dir, by: "now", runMs: 500 });
      expect(await ended(child(limit))).toBe(true);
      const env = { ...process.env, KB_HOME: store.home, KB_RECOVER_AGENT: FAKE, FAKE_PIDS: stop };
      const runner = Bun.spawn([process.execPath, join(ROOT, "hooks", "recover-run.ts"), "--cwd", dir], { env, stdout: "ignore", stderr: "ignore" });
      for (let i = 0; i < 400 && !(existsSync(stop) && readFileSync(stop, "utf8")); i++) await Bun.sleep(25);
      runner.kill("SIGTERM");
      await runner.exited;
      expect(await ended(child(stop))).toBe(true);
    } finally {
      for (const pid of started) if (runs(pid)) process.kill(pid, "SIGKILL");
      delete process.env.FAKE_PIDS;
      delete process.env.FAKE_SLEEP;
    }
  }, 30_000);

  // A session with no place to write to would start a runner that does nothing at each start, and nobody would see it.
  test("a session whose folder and repo are gone starts no runner and waits in kb status", () => {
    const store = tempStore();
    const gone = tempDir("kb-gone-");
    lost(store, "s1", gone, "2026-01-05T10:00:00Z", "github.com/example/deleted");
    lost(store, "unmeasured", gone, "2026-01-05T11:00:00Z", "github.com/example/deleted");
    recordWorth(store, "s1");
    rmSync(gone, { recursive: true, force: true });
    expect(wanted(store, "now")).toBe(false);
    // Only a session that a measure found worth a recovery waits. An unmeasured one ages out after 7 days.
    const items = kb(store, ["status", "--json"], { cwd: tempDir("kb-plain-") }).json.items.filter((item: { kind: string }) => item.kind === "unrecoverable");
    expect(items).toEqual([{ kind: "unrecoverable", part: "wait", what: "kb cannot save session s1: its folder and repo are gone.", command: "/kb:recover forget s1" }]);
  });

  test("recovers 2 sessions per start, this checkout first and then the newest, up to the daily limit", async () => {
    const store = tempStore();
    const here = tempDir("kb-plain-");
    const other = tempDir("kb-plain-");
    lost(store, "older-here", here, "2026-01-03T10:00:00Z");
    lost(store, "newest-other", other, "2026-01-05T10:00:00Z");
    lost(store, "oldest-other", other, "2026-01-01T10:00:00Z");
    machineConfig(store, { recoverPerDay: 3 });
    process.env.FAKE_RECOVER = "save";
    process.env.FAKE_RULES = '["Always run the release build before a push."]';
    expect((await runRecovery(store, { cwd: here, by: "now" })).map((d) => [d.session, d.saved])).toEqual([["older-here", true], ["newest-other", true]]);
    // The limit of the day leaves room for one more.
    expect((await runRecovery(store, { cwd: here, by: "now" })).map((d) => d.session)).toEqual(["oldest-other"]);
    expect(unsaved(store)).toEqual([]);
    lost(store, "fourth", here, "2026-01-06T10:00:00Z");
    expect(wanted(store, "now")).toBe(false);
    expect(await runRecovery(store, { cwd: here, by: "now" })).toEqual([]);

    // Each note is low, unconfirmed, verified when its session ended, and on the list of its session.
    const note = store.find("the-build-of-older-here-needs-a-flag")!;
    expect(note).toMatchObject({ confidence: "low", unconfirmed: true, last_verified: "2026-01-03T10:00:00Z" });
    expect(readLedger(store, "older-here")!.entries.map((e) => [e.id, e.change])).toEqual([[note.id, "created"]]);
    // One line per recovery, with the command that takes back that recovery only.
    const did = readLog(store).filter((e) => e.ev === "did");
    expect(did.map((e) => e.ev === "did" && [e.kind, e.notes, e.command])).toEqual([
      ["recover", 1, "kb trash --recovered-from older-here"],
      ["recover", 1, "kb trash --recovered-from newest-other"],
      ["recover", 1, "kb trash --recovered-from oldest-other"],
    ]);
    // A rule waits for the user, and reaches no note.
    expect(kb(store, ["unsaved", "--rules", "--json"]).json.map((r: { session: string }) => r.session)).toEqual(["oldest-other", "older-here", "newest-other"]);
    expect(store.notes().some((n) => n.body.includes("release build"))).toBe(false);
  });

  // The undo of a recovery must never trash a note that existed before it.
  test("kb trash --recovered-from trashes the new notes, gives an updated note its old text back, and runs only once", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    putNote(store, { id: "existing", body: "The text before.", last_verified: "2020-01-01T00:00:00Z" });
    putNote(store, { id: "untouched", body: "Not in the recovery." });
    process.env.FAKE_RECOVER = "update";
    process.env.FAKE_ID = "existing";
    const [done] = await runRecovery(store, { cwd: dir, by: "now" });
    expect(done).toMatchObject({ saved: true, notes: 2 });
    expect(store.find("existing")!.body).toContain("The text of the recovery.");
    // The list keeps the operation id of the update, which `kb revert` takes.
    expect(readLedger(store, "s1")!.entries.find((e) => e.id === "existing")).toMatchObject({ change: "updated", op: expect.stringMatching(/^[0-9a-f]{16}$/) });

    const undo = kb(store, ["trash", "--recovered-from", "s1"], { cwd: dir });
    expect(undo.code).toBe(0);
    expect(store.find("existing")).toMatchObject({ body: "The text before." });
    expect(store.find("existing")!.trashed).toBeFalsy();
    expect(store.find("the-build-of-s1-needs-a-flag")!.trashed).toBe(true);
    expect(store.find("untouched")!.trashed).toBeFalsy();
    // A second run changes nothing.
    const notes = JSON.stringify(store.notes({ trashed: true }).concat(store.notes()));
    expect(kb(store, ["trash", "--recovered-from", "s1"], { cwd: dir }).code).toBe(0);
    expect(JSON.stringify(store.notes({ trashed: true }).concat(store.notes()))).toBe(notes);
    // With no list left, it says so and changes nothing.
    rmSync(join(store.home, ".state", "recovered"), { recursive: true, force: true });
    const gone = kb(store, ["trash", "--recovered-from", "s1"], { cwd: dir });
    expect(gone.code).toBe(1);
    expect(gone.stderr).toContain("no recovery of session s1 is on record on this machine");
  });

  // The run of a recovery is a session too. Its own start must not start another runner.
  test("a session start starts the runner, but not inside a run and not in a headless run", async () => {
    const start = async (store: Store, session: string, vars: Record<string, string>) => {
      const run = Bun.spawn([process.execPath, HOOK], {
        stdin: Buffer.from(JSON.stringify({ source: "startup", session_id: session, cwd: tempDir("kb-plain-") })),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "cli", KB_HOME: store.home, KB_RECOVER_AGENT: "/usr/bin/false", ...vars },
      });
      expect(await run.exited).toBe(0);
      return existsSync(store.statePath(LOG));
    };
    for (const vars of [{ KB_RECOVER_RUN: "1" }, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }] as Record<string, string>[]) {
      const store = tempStore();
      lost(store, "s1", tempDir("kb-plain-"), "2026-01-05T10:00:00Z");
      expect(await start(store, "now", vars)).toBe(false);
    }
    const store = tempStore();
    lost(store, "s1", tempDir("kb-plain-"), "2026-01-05T10:00:00Z");
    expect(await start(store, "now", {})).toBe(true);
  }, 30_000);

  // A mark of an older kb has no repo id, and git can be slow. A session start must not wait for it.
  test("a session start asks git nothing about a past session", async () => {
    const store = tempStore();
    const old = tempDir("kb-plain-");
    lost(store, "s1", old, "2026-01-05T10:00:00Z");
    const mark = store.statePath("unsaved-s1.json");
    const { scope: _, root: __, ...legacy } = JSON.parse(readFileSync(mark, "utf8"));
    writeFileSync(mark, JSON.stringify({ ...legacy, logged: true }));
    // A git that takes 5 seconds for the folder of that session.
    const bin = tempDir("kb-bin-");
    const real = Bun.which("git")!;
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *"${old}"*) sleep 5 ;; esac\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const begin = performance.now();
    const run = Bun.spawn([process.execPath, HOOK], {
      stdin: Buffer.from(JSON.stringify({ source: "startup", session_id: "now", cwd: tempDir("kb-plain-") })),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CODE_ENTRYPOINT: "cli", KB_HOME: store.home, KB_RECOVER_AGENT: "/usr/bin/false" },
    });
    expect(await run.exited).toBe(0);
    expect(performance.now() - begin).toBeLessThan(4000);
  }, 30_000);

  // A clock that goes back must not give the day its room again.
  test("a clock that goes back a day keeps the limit of the day it left", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    machineConfig(store, { recoverPerDay: 1 });
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    lost(store, "s2", dir, "2026-01-04T10:00:00Z");
    process.env.FAKE_RECOVER = "save";
    const today = new Date(2026, 0, 10, 9);
    expect((await runRecovery(store, { cwd: dir, by: "now", clock: () => today })).map((d) => d.session)).toEqual(["s1"]);
    const yesterday = new Date(2026, 0, 9, 23);
    expect(wanted(store, "now", yesterday)).toBe(false);
    expect(await runRecovery(store, { cwd: dir, by: "now", clock: () => yesterday })).toEqual([]);
    expect(unsaved(store)).toEqual(["s2"]);
    // The next day has its own room.
    expect((await runRecovery(store, { cwd: dir, by: "now", clock: () => new Date(2026, 0, 11, 9) })).map((d) => d.session)).toEqual(["s2"]);
  });

  // A runner that crosses midnight must count each launch on its own day, or the new day gets its whole limit again.
  test("a runner that crosses midnight counts its second launch on the new day", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    machineConfig(store, { recoverPerDay: 2 });
    for (const [session, day] of [["s1", 8], ["s2", 7], ["s3", 6], ["s4", 5]] as const) lost(store, session, dir, `2026-01-0${day}T10:00:00Z`);
    process.env.FAKE_RECOVER = "save";
    // The clock is before midnight until the first helper wrote its note.
    const evening = new Date(2026, 0, 10, 23, 59);
    const morning = new Date(2026, 0, 11, 0, 1);
    const clock = () => (readLedger(store, "s1") ? morning : evening);
    expect((await runRecovery(store, { cwd: dir, by: "now", clock })).map((d) => d.session)).toEqual(["s1", "s2"]);
    // The new day has one launch, so a later runner has room for one more only.
    expect((await runRecovery(store, { cwd: dir, by: "now", clock: () => new Date(2026, 0, 11, 9) })).map((d) => d.session)).toEqual(["s3"]);
  });

  test("a limit lowered during a run stops the next launch", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    machineConfig(store, { recoverPerDay: 3 });
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    lost(store, "s2", dir, "2026-01-04T10:00:00Z");
    process.env.FAKE_RECOVER = "limit";
    expect((await runRecovery(store, { cwd: dir, by: "now" })).map((d) => d.session)).toEqual(["s1"]);
    expect(unsaved(store)).toEqual(["s2"]);
  });

  // A mark of an older kb has a size that is worth a recovery and no logged word. It must not wait forever.
  test("a measured mark of an older kb is recovered by itself", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    const mark = store.statePath("unsaved-s1.json");
    const { scope: _, ...legacy } = JSON.parse(readFileSync(mark, "utf8"));
    writeFileSync(mark, JSON.stringify({ ...legacy, size: { prompts: 3, chars: 5000, failed: 0 } }));
    expect(wanted(store, "now")).toBe(true);
    process.env.FAKE_RECOVER = "save";
    expect((await runRecovery(store, { cwd: dir, by: "now" })).map((d) => [d.session, d.saved])).toEqual([["s1", true]]);
    expect(readLog(store).some((e) => e.ev === "unsaved" && e.session === "s1")).toBe(true);
  });
});

describe("the verdicts of a recovery", () => {
  // Without them, a session that ended with no save says nothing of the notes it got. And a run
  // that read the conversation with nobody there must not confirm a note that no person read.
  test("judges the notes that loaded in the old session, confirms none, and the undo takes the verdicts back", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    const ended = "2026-01-05T10:00:00Z";
    lost(store, "s1", dir, ended);
    putNote(store, { id: "held", title: "The build needs the flag", unconfirmed: true });
    putNote(store, { id: "false", title: "The tests run with no database" });
    putNote(store, { id: "unsure", title: "The release has two steps" });
    putNote(store, { id: "judged", title: "The log is in the temp folder" });
    putNote(store, { id: "indexed", title: "Only a line of the index" });
    const at = "2026-01-05T09:00:00Z";
    logAt(store, at, { ev: "start", source: "startup", session: "s1", bodies: [], briefs: ["unsure"], index: ["indexed"], hidden: [], chars: { fixed: 0, index: 0, bodies: 0, total: 0 } });
    logAt(store, at, { ev: "fire", session: "s1", kind: "cmd", form: "body", note: "held", tool: "Bash", match: "bun run build" });
    logAt(store, at, { ev: "show", session: "s1", note: "false", why: "task" });
    logAt(store, at, { ev: "show", session: "s1", note: "judged", why: "task" });
    logAt(store, at, { ev: "verdict", session: "s1", note: "judged", verdict: "helped" });

    const copy = join(tempDir(), "conversation.md");
    // The answer also names a note that did not load and one with a verdict already: neither gets one.
    Object.assign(process.env, { FAKE_RECOVER: "judge", FAKE_ID: "held", FAKE_COPY: copy, FAKE_HELPED: '["held","indexed"]', FAKE_WRONG: '["false","judged"]' });
    try {
      expect(await runRecovery(store, { cwd: dir, by: "now" })).toEqual([expect.objectContaining({ session: "s1", saved: true, notes: 0 })]);
    } finally {
      for (const name of ["FAKE_COPY", "FAKE_HELPED", "FAKE_WRONG"]) delete process.env[name];
    }
    const text = readFileSync(copy, "utf8");
    expect(text).toContain("held | The build needs the flag");
    expect(text).toContain("unsure | The release has two steps");
    expect(text).not.toContain("Only a line of the index");
    expect(text).not.toContain("The log is in the temp folder");

    const given = () => readLog(store, { session: "s1" }).flatMap((e) => (e.ev === "verdict" && e.recovery ? [[e.note, e.verdict, e.t]] : []));
    expect(given()).toEqual([["held", "helped", ended], ["false", "wrong", ended]]);
    expect(store.find("held")!.unconfirmed).toBe(true);
    // The read of the run is a check, not a use of the note.
    expect(readLog(store).flatMap((e) => (e.ev === "show" && e.session !== "s1" ? [e.why] : []))).toEqual(["check"]);
    const counted = () => Object.fromEntries(summarize(readLog(store)).notes.map((n) => [n.id, [n.verdicts.helped, n.verdicts.wrong]]));
    expect(counted()).toMatchObject({ held: [1, 0], false: [0, 1], unsure: [0, 0], judged: [1, 0], indexed: [0, 0] });
    expect(judgments(store).get("false")?.wrong).toBe(ended);
    const did = readLog(store).flatMap((e) => (e.ev === "did" ? [[e.kind, e.command]] : []));
    expect(did).toEqual([["recover-verdicts", "kb trash --recovered-from s1"]]);

    const undo = kb(store, ["trash", "--recovered-from", "s1"], { cwd: dir });
    expect([undo.code, undo.stdout]).toEqual([0, expect.stringContaining("took back the verdicts on: held, false")]);
    expect(counted()).toMatchObject({ held: [0, 0], false: [0, 0], judged: [1, 0] });
    expect(judgments(store).get("false")).toBeUndefined();
  });

  // A session can open a note of another repo. A run reads only this session, so it must not flag that note there.
  test("judges only the notes of the recovered repo and the global ones", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    const [here, there] = ["github.com/example/here", "github.com/example/there"];
    lost(store, "s1", dir, "2026-01-05T10:00:00Z", here);
    putNote(store, { id: "own", scope: here });
    putNote(store, { id: "everywhere" });
    putNote(store, { id: "foreign", scope: there });
    for (const note of ["own", "everywhere", "foreign"]) logAt(store, "2026-01-05T09:00:00Z", { ev: "show", session: "s1", note, why: "task" });
    const copy = join(tempDir(), "conversation.md");
    Object.assign(process.env, { FAKE_RECOVER: "judge", FAKE_ID: "own", FAKE_COPY: copy, FAKE_HELPED: "[]", FAKE_WRONG: '["own","everywhere","foreign"]' });
    try {
      await runRecovery(store, { cwd: dir, by: "now" });
    } finally {
      for (const name of ["FAKE_COPY", "FAKE_HELPED", "FAKE_WRONG"]) delete process.env[name];
    }
    expect(readFileSync(copy, "utf8")).not.toContain("foreign |");
    const judged = () => readLog(store, { session: "s1" }).flatMap((e) => (e.ev === "verdict" ? [e.note] : []));
    expect(judged()).toEqual(["own", "everywhere"]);

    // The scope is checked again at the record: a note can move while the run works.
    const mark = { session: "s2", transcript: "", cwd: dir, ended: "2026-01-05T10:00:00Z" };
    expect(recordRecoveryVerdicts(store, mark, "run-2", here, [{ id: "foreign", verdict: "wrong" }])).toBe(0);
    expect(readLog(store, { session: "s2" })).toEqual([]);
  });

  // The list must be of the part that the run reads. The log has whole seconds and a mark has more.
  test("lists what loaded between the checkpoint and the end, with both seconds", () => {
    const store = tempStore();
    const loads: [string, string][] = [["before", "2026-01-05T08:59:59Z"], ["at-checkpoint", "2026-01-05T09:00:00Z"], ["at-end", "2026-01-05T10:00:00Z"], ["after", "2026-01-05T10:00:01Z"]];
    for (const [note, at] of loads) {
      putNote(store, { id: note });
      logAt(store, at, { ev: "show", session: "s1", note, why: "task" });
    }
    const mark = { session: "s1", transcript: "", cwd: "", since: "2026-01-05T09:00:00.500Z", ended: "2026-01-05T10:00:00.250Z" };
    expect(loadedNotes(store, mark, "global").map((n) => n.id)).toEqual(["at-checkpoint", "at-end"]);
  });

  // `kb log` shows the note as unjudged after the undo, so a later recovery must be able to judge it.
  test("a note whose verdict was taken back can be judged again", () => {
    const store = tempStore();
    putNote(store, { id: "noted" });
    logAt(store, "2026-01-05T09:00:00Z", { ev: "show", session: "s1", note: "noted", why: "task" });
    const mark = { session: "s1", transcript: "", cwd: "", ended: "2026-01-05T10:00:00Z" };
    const listed = () => loadedNotes(store, mark, "global").map((n) => n.id);
    recordRecoveryVerdicts(store, mark, "run-1", "global", [{ id: "noted", verdict: "wrong" }]);
    expect(listed()).toEqual([]);
    undoRecovery(store, "s1");
    expect(listed()).toEqual(["noted"]);
  });

  // A recovery verdict has the time of the session end, and a live verdict can have that second too.
  test("taking a verdict back keeps a live verdict of the same second", () => {
    const store = tempStore();
    const at = "2026-01-05T10:00:00Z";
    logAt(store, at, { ev: "verdict", session: "s1", note: "noted", verdict: "helped" });
    logAt(store, at, { ev: "verdict", session: "s1", note: "noted", verdict: "wrong", recovery: "run-1" });
    logAt(store, at, { ev: "unverdict", session: "s1", note: "noted", verdict: "wrong", recovery: "run-1" });
    expect(summarize(readLog(store)).notes.map((n) => n.verdicts)).toEqual([{ helped: 1, "not-needed": 0, wrong: 0 }]);
  });
});

describe("the undo of a recovery", () => {
  const NEW = "the-build-of-s1-needs-a-flag";

  // The undo must never trash what a person or a later write changed after the recovery.
  test("keeps and names a new note that was edited, confirmed or updated by a later recovery", async () => {
    const dir = tempDir("kb-plain-");
    process.env.FAKE_RECOVER = "save";
    const edits: [string, (store: Store) => void][] = [
      ["edited", (store) => expect(kb(store, ["add"], { stdin: JSON.stringify({ id: NEW, body: "The user wrote this." }) }).code).toBe(0)],
      ["confirmed", (store) => expect(kb(store, ["verdict", "helped", NEW, "--session", "now"]).code).toBe(0)],
    ];
    for (const [what, edit] of edits) {
      const store = tempStore();
      lost(store, "s1", dir, "2026-01-05T10:00:00Z");
      await runRecovery(store, { cwd: dir, by: "now" });
      edit(store);
      const text = JSON.stringify(store.find(NEW));
      for (const round of [1, 2]) {
        const undo = kb(store, ["trash", "--recovered-from", "s1"], { cwd: dir });
        expect([what, round, undo.code]).toEqual([what, round, 1]);
        expect(undo.stdout).toContain(`not taken back: ${NEW}: ${NEW} changed after the recovery wrote it`);
        expect(JSON.stringify(store.find(NEW))).toBe(text);
      }
    }

    // A later recovery updates the note. Its own undo gives the old text back, and then the first undo trashes it.
    const store = tempStore();
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    await runRecovery(store, { cwd: dir, by: "now" });
    lost(store, "s2", dir, "2026-01-06T10:00:00Z");
    process.env.FAKE_RECOVER = "update";
    process.env.FAKE_ID = NEW;
    await runRecovery(store, { cwd: dir, by: "now" });
    expect(store.find(NEW)!.body).toBe("The text of the recovery.");
    expect(kb(store, ["trash", "--recovered-from", "s1"], { cwd: dir }).code).toBe(1);
    expect(store.find(NEW)!.trashed).toBeFalsy();
    expect(kb(store, ["trash", "--recovered-from", "s2"], { cwd: dir }).code).toBe(0);
    expect(kb(store, ["trash", "--recovered-from", "s1"], { cwd: dir }).code).toBe(0);
    expect(store.find(NEW)!.trashed).toBe(true);
  });

  // A write that stops between the list entry and the note must still be on the list, or the undo misses it.
  test("a write that stops before its note lands is on the list, and the undo needs nothing for it", () => {
    if (process.getuid?.() === 0) return; // root writes in a read-only folder
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    putNote(store, { id: "existing", body: "The text before." });
    const notes = join(store.home, "notes", "global");
    mkdirSync(notes, { recursive: true });
    const add = (input: object) => kb(store, ["add", "--recovered-from", "s1"], { cwd: dir, stdin: JSON.stringify(input) });
    chmodSync(notes, 0o500);
    try {
      expect(add({ title: "A fact of the old session", kind: "decision", scope: "global", new: true, body: "It holds." }).code).toBe(1);
      expect(add({ id: "existing", body: "The text of the recovery." }).code).toBe(1);
    } finally {
      chmodSync(notes, 0o700);
    }
    expect(store.find("a-fact-of-the-old-session")).toBeUndefined();
    expect(store.find("existing")!.body).toBe("The text before.");
    expect(readLedger(store, "s1")!.entries.map((e) => [e.id, e.change])).toEqual([
      ["a-fact-of-the-old-session", "created"],
      ["existing", "updated"],
    ]);
    const undo = kb(store, ["trash", "--recovered-from", "s1"], { cwd: dir });
    expect(undo.code).toBe(0);
    expect(store.find("existing")!.body).toBe("The text before.");
    expect(readLedger(store, "s1")!.entries.every((e) => e.done)).toBe(true);
  });
});

// The run reads an old conversation with nobody there. Its kb commands must stay inside the run's limits, whatever it passes.
describe("the limits of a kb command in a run", () => {
  /** A store with a recovery of s1 under way, a repo with a note on a changed file, and the run's folder. */
  function setup() {
    const store = tempStore();
    const repo = tempRepo({ remote: "https://github.com/example/limits.git" });
    const login = (password: string) => writeFileSync(join(repo, "db.ts"), `export function connect() {\n  return login("admin", "${password}");\n}\n`);
    login("hunter2");
    sh(repo, "git", "add", "-A");
    sh(repo, "git", "commit", "-q", "-m", "db");
    const id = kb(store, ["add", "--json"], { cwd: repo, stdin: JSON.stringify({ title: "The connect function holds the database login", kind: "gotcha", body: "See connect.", anchors: ["db.ts#connect"] }) }).json.id as string;
    login("hunter3");
    lost(store, "s1", repo, "2026-01-05T10:00:00Z");
    const dir = tempDir("kb-run-");
    const outside = tempDir("kb-outside-");
    const note = (folder: string) => {
      const path = join(folder, "note.json");
      writeFileSync(path, JSON.stringify({ title: "A fact of the old session", kind: "gotcha", scope: "global", new: true, body: "The old session found it." }));
      return path;
    };
    // The runner's claim, and the end of the mark that it read.
    const token = takeClaim(store, { session: "s1", ended: "2026-01-05T10:00:00Z" })!;
    const env = { KB_RECOVER_RUN: "run1", KB_RECOVER_SESSION: "s1", KB_RECOVER_TOKEN: token, KB_RECOVER_ENDED: "2026-01-05T10:00:00Z", KB_RECOVER_DIR: dir, KB_RECOVER_REPO: repo };
    return { store, repo, id, dir, outside, note, env };
  }

  test("kb show prints no changed lines of the repo, and no command takes --repo", () => {
    const { store, repo, id, dir, env } = setup();
    // Outside a run, the changed lines are there: the plain password is too short for the mask.
    expect(kb(store, ["show", id], { cwd: repo }).stdout).toContain("hunter");
    const shown = kb(store, ["show", id], { cwd: dir, env });
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("See connect.");
    expect(shown.stdout).not.toContain("hunter");
    for (const args of [["show", id, "--repo", repo], ["search", "database", "--repo", repo]]) {
      const refused = kb(store, args, { cwd: dir, env });
      expect([args[0], refused.code]).toEqual([args[0], 1]);
      expect(refused.stdout + refused.stderr).not.toContain("hunter");
    }
    // The checkout comes from the run: a search ranks the notes of the old session's repo.
    expect(kb(store, ["search", "database"], { cwd: dir, env }).stdout).toContain(id);
  });

  test("kb add writes only for the session of the run, from a file in its folder, and no other command runs", () => {
    const { store, dir, outside, note, env } = setup();
    const count = () => store.notes().length;
    const before = count();
    const refused = [
      ["add", "--file", note(outside), "--recovered-from", "s1"],
      ["add", "--file", note(dir)],
      ["add", "--file", note(dir), "--recovered-from", "other"],
      ["add", "--recovered-from", "s1"],
      ["list"],
      ["trash", "--recovered-from", "s1"],
      ["sync"],
      ["saved", "s1"],
    ];
    for (const args of refused) {
      const result = kb(store, args, { cwd: dir, env, stdin: args.includes("--file") ? undefined : readFileSync(note(dir), "utf8") });
      expect([args.join(" "), result.code]).toEqual([args.join(" "), 1]);
    }
    expect(count()).toBe(before);
    expect(allUnsaved(store).map((mark) => mark.session)).toEqual(["s1"]);
    // A link in the folder to a file outside it is outside it too.
    symlinkSync(note(outside), join(dir, "link.json"));
    expect(kb(store, ["add", "--file", join(dir, "link.json"), "--recovered-from", "s1"], { cwd: dir, env }).code).toBe(1);
    // The write the run needs: unconfirmed, on the list of the run.
    const added = kb(store, ["add", "--json", "--file", note(dir), "--recovered-from", "s1"], { cwd: dir, env });
    expect(added.code).toBe(0);
    expect(store.find(added.json.id)).toMatchObject({ unconfirmed: true, confidence: "low" });
    expect(readLedger(store, "s1")!.entries).toMatchObject([{ id: added.json.id, change: "created", run: "run1" }]);
  });

  // The helper writes the --as-of. A time after the end of the session would put old text over a newer check of a note.
  test("kb add in a run takes the time of the mark and refuses another --as-of", () => {
    const { store, dir, env } = setup();
    putNote(store, { id: "checked-later", body: "Checked after the session.", last_verified: "2026-02-01T00:00:00Z" });
    const update = join(dir, "update.json");
    writeFileSync(update, JSON.stringify({ id: "checked-later", body: "The old advice." }));
    const add = (...flags: string[]) => kb(store, ["add", "--json", "--file", update, "--recovered-from", "s1", ...flags], { cwd: dir, env });
    for (const later of ["2026-03-01T00:00:00Z", "2026-01-05T10:00:01Z"]) {
      const refused = add("--as-of", later);
      expect([later, refused.code]).toEqual([later, 1]);
      expect(refused.stdout + refused.stderr).toContain("an automatic recovery writes as of the end of the session");
    }
    expect(store.find("checked-later")!.body).toBe("Checked after the session.");
    // The time of the mark, in any form or left out, finds the newer check and changes nothing.
    for (const flags of [[], ["--as-of", "2026-01-05T11:00:00+01:00"]]) expect(add(...flags).json).toMatchObject({ status: "newer", id: "checked-later" });
    expect(store.find("checked-later")!.body).toBe("Checked after the session.");
  });

  // After a long sleep of the machine, or after its runner died, a helper can run on when another runner took its claim over.
  test("kb add in a run writes nothing once another runner took over the claim", () => {
    const { store, dir, note, env } = setup();
    const before = store.notes().length;
    // The claim is stale an hour later, and the next runner takes it over.
    expect(takeClaim(store, { session: "s1", ended: "2026-01-05T10:00:00Z" }, Date.now() + CLAIM_MS + 60_000)).toBeTruthy();
    const refused = kb(store, ["add", "--file", note(dir), "--recovered-from", "s1"], { cwd: dir, env });
    expect(refused.code).toBe(1);
    expect(refused.stdout + refused.stderr).toContain("another runner took over the recovery of the session s1");
    expect(store.notes().length).toBe(before);
    expect(readLedger(store, "s1")).toBeNull();
  });

  // The user resumes the session and ends it again while the helper works: old text must not get the new time.
  test("kb add in a run writes nothing once the session has a newer mark", () => {
    const { store, repo, dir, note, env } = setup();
    const before = store.notes().length;
    lost(store, "s1", repo, "2026-02-01T10:00:00Z");
    const refused = kb(store, ["add", "--file", note(dir), "--recovered-from", "s1"], { cwd: dir, env });
    expect(refused.code).toBe(1);
    expect(refused.stdout + refused.stderr).toContain("the mark of the session s1 changed after this run read it");
    expect(store.notes().length).toBe(before);
  });

  // An update can carry a time of its own. Only kb says when a note was checked.
  test("kb add in a run drops the time fields of its input and writes as of the end of the session", () => {
    const { store, dir, env } = setup();
    putNote(store, { id: "older", body: "Checked before the session.", last_verified: "2026-01-01T00:00:00Z" });
    const update = (fields: Record<string, unknown>) => {
      writeFileSync(join(dir, "update.json"), JSON.stringify({ id: "older", ...fields }));
      return kb(store, ["add", "--json", "--file", join(dir, "update.json"), "--recovered-from", "s1"], { cwd: dir, env });
    };
    const only = update({ last_verified: "2026-06-01T00:00:00Z" });
    expect(only.code).toBe(1);
    expect(only.stdout + only.stderr).toContain("this update of older changes none");
    expect(store.find("older")!.last_verified).toBe("2026-01-01T00:00:00Z");
    // The same text in another form is no change: kb trims the body and drops an empty list.
    const same = update({ body: "Checked before the session.\n", triggers: [], supersedes: [] });
    expect(same.code).toBe(1);
    expect(same.stdout + same.stderr).toContain("this update of older changes none");
    expect(store.find("older")!.last_verified).toBe("2026-01-01T00:00:00Z");
    expect(update({ body: "The advice of the session.", last_verified: "2026-06-01T00:00:00Z", verified_at_commit: "abc1234" }).code).toBe(0);
    const note = store.find("older")!;
    expect(note).toMatchObject({ body: "The advice of the session.", last_verified: "2026-01-05T10:00:00Z", confidence: "low", unconfirmed: true });
    expect(note.verified_at_commit).not.toBe("abc1234");
  });

  // A run fails closed: a lost or changed variable must not take the path of a /kb:recover or pass the fence.
  test("kb add with a part of the variables of a run, or an end time that its claim does not hold, writes nothing", () => {
    const { store, repo, dir, note, env } = setup();
    const before = store.notes().length;
    for (const run of [{ KB_RECOVER_RUN: "" }, { KB_RECOVER_RUN: "run1", KB_RECOVER_TOKEN: "" }]) {
      const refused = kb(store, ["add", "--file", note(dir), "--recovered-from", "s1"], { cwd: dir, env: { ...env, ...run } });
      expect(refused.code).toBe(1);
      expect(refused.stdout + refused.stderr).toContain("lacks one, so it writes nothing");
    }
    // The session ran again. Its token is still good, but the claim holds the end of the old mark.
    lost(store, "s1", repo, "2026-02-01T10:00:00Z");
    const newer = kb(store, ["add", "--file", note(dir), "--recovered-from", "s1"], { cwd: dir, env: { ...env, KB_RECOVER_ENDED: "2026-02-01T10:00:00Z" } });
    expect(newer.code).toBe(1);
    expect(newer.stdout + newer.stderr).toContain("another runner took over the recovery of the session s1");
    expect(store.notes().length).toBe(before);
    expect(readLedger(store, "s1")).toBeNull();
  });

  // An update with no new content would only mark a confirmed note unconfirmed again.
  test("kb add in a run refuses an update that changes no content of the note", () => {
    const { store, dir, env } = setup();
    putNote(store, { id: "kept", body: "A confirmed fact." });
    for (const fields of [{ new: true, last_verified: "2026-06-01T00:00:00Z" }, { body: "A confirmed fact.", scope: "global" }]) {
      writeFileSync(join(dir, "update.json"), JSON.stringify({ id: "kept", ...fields }));
      const refused = kb(store, ["add", "--file", join(dir, "update.json"), "--recovered-from", "s1"], { cwd: dir, env });
      expect(refused.code).toBe(1);
      expect(refused.stdout + refused.stderr).toContain("this update of kept changes none");
    }
    expect(store.find("kept")!.unconfirmed).toBeUndefined();
    expect(readLedger(store, "s1")).toBeNull();
  });

  // A /kb:recover of the same session may write while the run works. The run must not claim that write as its own.
  test("the did line of a run counts only the notes of that run", async () => {
    const store = tempStore();
    const dir = tempDir("kb-plain-");
    lost(store, "s1", dir, "2026-01-05T10:00:00Z");
    process.env.FAKE_RECOVER = "beside";
    const [done] = await runRecovery(store, { cwd: dir, by: "now" });
    expect(done).toMatchObject({ session: "s1", saved: false, notes: 0 });
    expect(readLedger(store, "s1")!.entries).toHaveLength(1);
    expect(readLog(store).some((e) => e.ev === "did")).toBe(false);
  });
});

describe("the text of an automatic run", () => {
  // Made up here, not written in the source: a scanner of the repo must not take them for real keys.
  const rand = (n: number, chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789") => `${Array.from({ length: n - 1 }, () => chars[Math.floor(Math.random() * chars.length)]).join("")}7`;
  const said = () => [
    `the key is ${"sk-ant-"}api03-${rand(48)}`,
    `my GitHub token ${"gh"}p_${rand(36)}`,
    `the AWS key ${"AK"}IA${rand(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`,
    `curl -H "Authorization: Bearer ${rand(32)}"`,
    `set token=${rand(28)}`,
    `the password: ${rand(6)}7${rand(5)}!`,
    "my pin is 4821",
    "the PIN: 739104",
    "the password 90210345",
    "the token 88412093",
    "the one-time code is 552211",
  ];

  // What reaches a run that nobody reads along: no commit subject, no old note title, no next call, no secret.
  test("holds the least text that a save needs, and no secret of a common shape", async () => {
    const store = tempStore();
    const repo = tempRepo();
    const ended = "2026-01-05T10:00:00Z";
    sh(repo, "git", "commit", "-q", "--allow-empty", "-m", "Move the login to the new provider");
    const old = putNote(store, { id: "the-login-moved", title: "The login moved to the new provider" });
    const secrets = said();
    const transcript = join(tempDir("kb-transcript-"), "s1.jsonl");
    const line = (type: string, content: unknown[]) => JSON.stringify({ type, message: { role: type, content } });
    writeFileSync(
      transcript,
      [
        line("user", [{ type: "text", text: `Set up the login. ${"word ".repeat(400)}\n${secrets.join("\n")}` }]),
        line("assistant", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun run login" } }]),
        line("user", [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "error: no provider is set" }]),
        line("assistant", [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bun run login --provider next-step-call" } }]),
        line("user", [{ type: "tool_result", tool_use_id: "t2", content: "ok" }]),
        line("assistant", [{ type: "text", text: "The login needs the --provider flag." }]),
      ].join("\n"),
    );
    recordUnsaved(store, { session: "s1", transcript, cwd: repo, ended, reason: "clear", scope: "global", root: repo, notes: [old.id] });
    recordWorth(store, "s1", { prompts: 3, chars: 5000, failed: 1 });
    const copy = join(tempDir(), "conversation.md");
    Object.assign(process.env, { FAKE_RECOVER: "copy", FAKE_COPY: copy });
    try {
      await runRecovery(store, { cwd: repo, by: "now" });
    } finally {
      delete process.env.FAKE_COPY;
    }
    const text = readFileSync(copy, "utf8");
    expect(text).toContain("since it ended: 2");
    expect(text).not.toContain("Move the login");
    expect(text).toContain(old.id);
    expect(text).not.toContain(old.title);
    expect(text).toContain("bun run login");
    expect(text).toContain("no provider is set");
    expect(text).toContain("The login needs the --provider flag.");
    expect(text).not.toContain("next-step-call");
    for (const secret of secrets) expect(text).not.toContain(secret.split(/[\s:=]+/).at(-1)!.replace(/"$/, ""));
    expect(text.match(/<masked: [^>]+>/g)?.length).toBe(secrets.length);
  });

  // A note can hold a secret that no mask took: kb add refuses it, also in a recovery.
  test("kb add refuses a recovered note with a secret of a common shape", () => {
    const store = tempStore();
    lost(store, "s1", tempDir("kb-plain-"), "2026-01-05T10:00:00Z");
    const dir = tempDir();
    for (const secret of said()) {
      const file = join(dir, "note.json");
      writeFileSync(file, JSON.stringify({ title: "The login of the test server", kind: "gotcha", scope: "global", body: `Use it so: ${secret}.` }));
      const result = kb(store, ["add", "--file", file, "--recovered-from", "s1"]);
      expect({ secret, code: result.code, refused: /secret|password|PIN|token|key|credential/i.test(result.stderr) }).toEqual({ secret, code: 1, refused: true });
    }
    expect(readLedger(store, "s1")).toBeNull();
  });
});
