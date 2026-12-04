import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readLog } from "../cli/log.ts";
import { readClaim, readLedger } from "../cli/recovery.ts";
import { allUnsaved, recordUnsaved, recordWorth } from "../cli/session.ts";
import type { Store } from "../cli/store.ts";
import { LOG, runRecovery, wanted } from "../hooks/recover-run.ts";
import { ROOT, kb, machineConfig, putNote, tempDir, tempStore } from "./helpers.ts";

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
      expect(readClaim(store, "s1")).toMatchObject({ attempts: attempt, error: "API Error: the usage limit is reached" });
    }
    expect(await runRecovery(store, { cwd: dir, by: "now" })).toEqual([]);
    expect(wanted(store, "now")).toBe(false);
    expect(unsaved(store)).toEqual(["s1"]);
    expect(readLog(store).some((e) => e.ev === "did" || e.ev === "recover")).toBe(false);
    const items = kb(store, ["status", "--json"], { cwd: dir }).json.items;
    expect(items).toContainEqual({ kind: "recover-failed", part: "wait", what: "kb could not recover 1 past session by itself: API Error: the usage limit is reached", command: "/kb:recover all" });
    expect(items.some((item: { command: string }) => item.command === "/kb:recover")).toBe(false);
  });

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
