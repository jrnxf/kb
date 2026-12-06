import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildContext } from "../cli/context.ts";
import { judgments, lastActivity, rollUp } from "../cli/log.ts";
import { recordRecoveryVerdicts, undoRecovery } from "../cli/recovery.ts";
import { findStale } from "../cli/stale.ts";
import { Store } from "../cli/store.ts";
import { tidyTrash } from "../cli/write.ts";
import { syncNow } from "../cli/sync.ts";
import { daysAgo, kb, legacyUsage, logAt, machineConfig, plain, putNote, sh, tempDir } from "./helpers.ts";

/** Two machines: two clones of one bare remote. */
function twoMachines(): { a: Store; b: Store } {
  const base = tempDir("kb-sync-");
  const remote = join(base, "remote.git");
  sh(base, "git", "init", "-q", "--bare", "-b", "main", remote);
  const make = (name: string) => {
    const home = join(base, name);
    sh(base, "git", "clone", "-q", remote, home);
    const store = new Store(home);
    store.ensure();
    // Background sync is off, so each test controls the order of events.
    machineConfig(store, { sync: false });
    return store;
  };
  return { a: make("a"), b: make("b") };
}

describe("kb sync", () => {
  test("without a remote it does nothing", () => {
    const store = new Store(join(tempDir(), "store"));
    store.ensure();
    expect(syncNow(store).status).toBe("no-remote");
  });

  test("a write starts a background sync that reaches the remote with no kb sync call", async () => {
    const { a, b } = twoMachines();
    // Sync is a key of each machine, so each one turns it on.
    for (const store of [a, b]) machineConfig(store, { sync: true });
    const added = kb(a, ["add", "--json"], { stdin: JSON.stringify({ title: "Pushed in the background", kind: "gotcha", body: "x", scope: "global" }) });
    expect(added.json.status).toBe("created");
    const remoteLog = () => Bun.spawnSync(["git", "-C", join(a.home, "..", "remote.git"), "log", "--format=%s", "main"], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
    for (let i = 0; i < 100 && !remoteLog().includes("kb: add pushed-in-the-background"); i++) await Bun.sleep(100);
    expect(remoteLog()).toContain("kb: add pushed-in-the-background");
    expect(syncNow(b)).toMatchObject({ status: "ok" });
    expect(b.find("pushed-in-the-background")).toBeDefined();
  });

  test("a note added on one machine arrives on the other", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "from-a", title: "Written on machine A" });
    expect(syncNow(a)).toMatchObject({ status: "ok" });
    expect(syncNow(b)).toMatchObject({ status: "ok" });
    expect(b.find("from-a")?.title).toBe("Written on machine A");
    // Generated files are rebuilt on the machine that received the note.
    expect(readFileSync(join(b.home, "INDEX.md"), "utf8")).toContain("from-a");
  });

  test("the counters of an older kb go into the roll-ups once, and each machine reads the newest last use", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "shared" });
    syncNow(a);
    syncNow(b);
    // Both counter files are in both stores, as an older kb synced them.
    for (const store of [a, b]) {
      legacyUsage(store, "machine-a", { shared: { uses: 1, last_used: "2026-03-01T00:00:00Z" } });
      legacyUsage(store, "machine-b", { shared: { uses: 2, last_used: "2026-04-02T00:00:00Z" } });
      sh(store.home, "git", "add", "-A");
      sh(store.home, "git", "commit", "-q", "-m", "older kb");
    }
    expect(syncNow(a).status).toBe("ok");
    expect(syncNow(b).status).toBe("ok");
    expect(syncNow(a).status).toBe("ok");
    for (const store of [a, b]) {
      expect(lastActivity(store).get("shared")).toBe("2026-04-02T00:00:00Z");
      expect(existsSync(join(store.home, "usage"))).toBe(false);
      expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    }
  });

  // The roll-up is written once per day. A verdict that was taken back must not stay on the other machine until then.
  test("a verdict of a recovery that is taken back leaves the other machine with the next sync, on the same day", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "judged" });
    const mark = { session: "s1", transcript: "", cwd: plain(), ended: daysAgo(2) };
    recordRecoveryVerdicts(a, mark, "run-1", "global", [{ id: "judged", verdict: "wrong" }]);
    expect(syncNow(a).status).toBe("ok");
    expect(syncNow(b).status).toBe("ok");
    expect(judgments(b).get("judged")?.wrong).toBe(mark.ended);

    undoRecovery(a, "s1");
    expect(syncNow(a).status).toBe("ok");
    expect(syncNow(b).status).toBe("ok");
    expect(judgments(b).get("judged")?.wrong).toBeUndefined();
  });

  // The undo can land while a roll-up runs: the roll-up read the log before it, and writes its day after it.
  test("a roll-up that was running during an undo does not keep the verdict that the undo took back", () => {
    const { a } = twoMachines();
    putNote(a, { id: "judged" });
    const mark = { session: "s1", transcript: "", cwd: plain(), ended: daysAgo(2) };
    recordRecoveryVerdicts(a, mark, "run-1", "global", [{ id: "judged", verdict: "wrong" }]);
    const track = a.track.bind(a);
    let undone = false;
    // The roll-up has read the log and written its file. Its day is not marked yet.
    a.track = (path) => {
      if (!undone) {
        undone = true;
        undoRecovery(a, "s1");
      }
      track(path);
    };
    rollUp(a);
    expect(undone).toBe(true);
    const file = join(a.home, "activity", `${a.local().machine}.json`);
    expect(readFileSync(file, "utf8")).toContain('"wrong"');
    rollUp(a);
    expect(readFileSync(file, "utf8")).not.toContain('"wrong"');
  });

  // The undo can stop after the log has its line and before it did anything else.
  test("an undo that stops after it logged the retraction still makes the roll-up due", () => {
    const { a } = twoMachines();
    putNote(a, { id: "judged" });
    const mark = { session: "s1", transcript: "", cwd: plain(), ended: daysAgo(2) };
    recordRecoveryVerdicts(a, mark, "run-1", "global", [{ id: "judged", verdict: "wrong" }]);
    rollUp(a);
    const file = join(a.home, "activity", `${a.local().machine}.json`);
    expect(readFileSync(file, "utf8")).toContain('"wrong"');
    // The step after the log line is the stale count, and it fails as a process that dies would.
    const statePath = a.statePath.bind(a);
    a.statePath = (...parts) => {
      if (parts.at(-1) === "stale.json") throw new Error("the process stopped");
      return statePath(...parts);
    };
    expect(() => undoRecovery(a, "s1")).toThrow("the process stopped");
    a.statePath = statePath;
    rollUp(a);
    expect(readFileSync(file, "utf8")).not.toContain('"wrong"');
  });

  test("the event log stays on its machine, and its roll-up reaches the other one with a sync", () => {
    const { a, b } = twoMachines();
    // Old enough to expire where nobody opens it.
    putNote(a, { id: "shared", last_verified: daysAgo(120) });
    putNote(a, { id: "judged", last_verified: daysAgo(10) });
    syncNow(a);
    syncNow(b);
    const stale = (store: Store) => findStale(store, plain()).candidates.map((c) => `${c.id}:${c.reason}`);
    expect(stale(b)).toEqual(["shared:expired"]);

    // Machine A opens the note every week. Machine B never does.
    logAt(a, daysAgo(3), { ev: "show", note: "shared", why: "task" });
    logAt(a, daysAgo(2), { ev: "verdict", session: "s1", note: "judged", verdict: "wrong" });
    const opened = lastActivity(a).get("shared")!;
    expect(syncNow(a).status).toBe("ok");
    expect(syncNow(b).status).toBe("ok");
    // The log is in no commit. The roll-up of machine A is, and no other file of that kind.
    const tracked = sh(b.home, "git", "ls-files").split("\n");
    expect(tracked.filter((file) => file.startsWith(".state"))).toEqual([]);
    expect(tracked.filter((file) => file.startsWith("activity/"))).toEqual([`activity/${a.local().machine}.json`]);
    expect(sh(a.home, "git", "log", "-1", "--format=%s")).toBe("kb: sync");
    // So the note does not expire on machine B, and B sees the verdict of A.
    expect(lastActivity(b).get("shared")).toBe(opened);
    expect(judgments(b).get("judged")?.wrong).toBeDefined();
    expect(stale(b)).toEqual(["judged:judged-wrong"]);
    expect(stale(a)).toEqual(["judged:judged-wrong"]);

    // Machine B has activity of its own. Each machine writes its own file, so the two never conflict.
    logAt(b, daysAgo(1), { ev: "show", note: "judged", why: "task" });
    logAt(a, daysAgo(1), { ev: "fire", kind: "path", form: "title", note: "shared", tool: "Read", match: "a.ts" });
    const tomorrow = new Date(Date.now() + 86_400_000);
    expect(syncNow(b).status).toBe("ok");
    expect(syncNow(a, tomorrow).status).toBe("ok");
    expect(syncNow(b).status).toBe("ok");
    expect(a.local().machine).not.toBe(b.local().machine);
    for (const store of [a, b]) expect(sh(store.home, "git", "ls-files", "activity").split("\n").sort()).toEqual([`activity/${a.local().machine}.json`, `activity/${b.local().machine}.json`].sort());
    expect(lastActivity(a).get("judged")).toBe(lastActivity(b).get("judged")!);
    expect(lastActivity(b).get("shared")).toBe(lastActivity(a).get("shared")!);

    // A fresh clone has no log at all. It still knows what is active.
    const fresh = new Store(join(a.home, "..", "c"));
    sh(join(a.home, ".."), "git", "clone", "-q", join(a.home, "..", "remote.git"), fresh.home);
    expect(lastActivity(fresh).get("shared")).toBe(lastActivity(a).get("shared")!);
    expect(stale(fresh)).toEqual(["judged:judged-wrong"]);
  });

  test("a new note on one machine never takes the id of a note that another machine has activity for", () => {
    const { a, b } = twoMachines();
    const add = (store: Store, title: string) => kb(store, ["add", "--json"], { stdin: JSON.stringify({ title, kind: "gotcha", body: "x", scope: "global" }) }).json;
    expect(add(a, "The cache key").id).toBe("the-cache-key");
    // Machine A works with the note, then deletes it.
    expect(kb(a, ["show", "the-cache-key"]).code).toBe(0);
    expect(syncNow(a).status).toBe("ok");
    expect(kb(a, ["delete", "the-cache-key"]).code).toBe(0);
    expect(syncNow(a).status).toBe("ok");
    expect(syncNow(b).status).toBe("ok");
    // Machine B has no such note and no event for it. The roll-up of A says the id has a history.
    expect(b.notes()).toEqual([]);
    expect(existsSync(join(b.home, ".state", "log"))).toBe(false);
    expect(add(b, "The cache key")).toMatchObject({ status: "created", id: "the-cache-key-2" });
    // An id that no machine has a history for is free.
    expect(add(b, "Another fact").id).toBe("another-fact");
  });

  test("different notes changed on both machines merge", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "one" });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "two" });
    putNote(b, { id: "three" });
    expect(syncNow(a).status).toBe("ok");
    expect(syncNow(b).status).toBe("ok");
    expect(syncNow(a).status).toBe("ok");
    for (const store of [a, b]) expect(store.notes().map((n) => n.id).sort()).toEqual(["one", "three", "two"]);
  });

  test("a note that both machines changed keeps both copies, and the sync goes on", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: "original" });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: "edit from A", last_verified: "2026-02-01T00:00:00Z" });
    putNote(b, { id: "same", body: "edit from B", last_verified: "2026-03-01T00:00:00Z" });
    putNote(b, { id: "only-b" });
    expect(syncNow(a).status).toBe("ok");

    const result = syncNow(b);
    expect(result.status).toBe("ok");
    expect(result.merged).toEqual([{ id: "same", copy: "same-conflict", kept: "this machine" }]);
    expect(result.detail).toContain("kb kept the copy verified last (from this machine) and put the other in the trash as same-conflict");
    // B verified its copy last, so it stays. A's copy waits in the trash, and B's other note is pushed.
    expect(b.find("same")!.body).toBe("edit from B");
    expect(b.find("same-conflict")).toMatchObject({ trashed: true, body: "edit from A" });
    expect(sh(b.home, "git", "status", "--porcelain")).toBe("");
    expect(sh(b.home, "git", "rev-list", "--count", "origin/main..HEAD")).toBe("0");
    expect(sh(b.home, "git", "rev-list", "--count", "HEAD..origin/main")).toBe("0");

    // Each session start names it while the copy is in the trash.
    const notice = "kb sync merged a note. Two machines changed same: kb kept the copy verified last and put the other in the trash as same-conflict";
    expect(buildContext(b, plain()).text).toContain(notice);
    // The copy syncs, so machine A learns that its edit went to the trash.
    expect(syncNow(a).status).toBe("ok");
    expect(a.find("same")!.body).toBe("edit from B");
    expect(a.find("same-conflict")).toMatchObject({ trashed: true, body: "edit from A", conflict_of: "same" });
    expect(buildContext(a, plain()).text).toContain(notice);
    // The trash does not clear it until someone acts.
    expect(tidyTrash(a, "2030-01-01T00:00:00Z")).toEqual([]);
    expect(a.find("same-conflict")).toBeDefined();
    // A copy that comes back is a note, and no conflict copy.
    expect(kb(a, ["restore", "same-conflict"]).code).toBe(0);
    expect(a.find("same-conflict")).toMatchObject({ trashed: false, body: "edit from A" });
    expect(a.find("same-conflict")!.conflict_of).toBeUndefined();
    expect(kb(b, ["delete", "same-conflict"]).code).toBe(0);
    expect(buildContext(b, plain()).text).not.toContain("kb sync merged");
    expect(syncNow(b).status).toBe("ok");
    expect(syncNow(a).status).toBe("ok");
    expect(buildContext(a, plain()).text).not.toContain("kb sync merged");
  });

  test("a note that several local commits changed gets one decision and one copy", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: "original" });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: "edit from A", last_verified: "2026-02-01T00:00:00Z" });
    syncNow(a);
    for (const [body, verified] of [["first from B", "2026-01-02T00:00:00Z"], ["second from B", "2026-01-03T00:00:00Z"], ["third from B", "2026-03-01T00:00:00Z"]] as const) {
      putNote(b, { id: "same", body, last_verified: verified });
      expect(b.commit(`kb: edit ${body}`, { all: true })).toBe(true);
    }
    const result = syncNow(b);
    expect(result.merged).toEqual([{ id: "same", copy: "same-conflict", kept: "this machine" }]);
    expect(b.find("same")!.body).toBe("third from B");
    expect(b.notes({ trashed: true }).map((n) => n.id)).toEqual(["same-conflict"]);
    expect(b.find("same-conflict")!.body).toBe("edit from A");
  });

  test("the copy takes an id that no note has in any scope, in the trash or with a history", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", scope: "example/repo", body: "original" });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", scope: "example/repo", body: "edit from A" });
    putNote(b, { id: "same", scope: "example/repo", body: "edit from B" });
    // Another scope has a note with the id of the copy, and the id -conflict-2 has a history.
    putNote(b, { id: "same-conflict", scope: "global" });
    putNote(b, { id: "same-conflict-3", scope: "example/other" }, true);
    logAt(b, daysAgo(2), { ev: "show", note: "same-conflict-2", why: "task" });
    syncNow(a);
    expect(syncNow(b).merged).toEqual([{ id: "same", copy: "same-conflict-4", kept: "the remote" }]);
    expect(b.find("same-conflict-4")).toMatchObject({ scope: "example/repo", trashed: true, body: "edit from B" });
    expect(b.find("same-conflict")!.scope).toBe("global");
  });

  test("on a tie the remote copy stays", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: "original" });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: "edit from A" });
    putNote(b, { id: "same", body: "edit from B" });
    syncNow(a);
    expect(syncNow(b).merged).toEqual([{ id: "same", copy: "same-conflict", kept: "the remote" }]);
    expect(b.find("same")!.body).toBe("edit from A");
    expect(b.find("same-conflict")!.body).toBe("edit from B");
  });

  test("a conflict kb cannot merge names the file, fails, and the steps it gives fix it", () => {
    const { a, b } = twoMachines();
    writeFileSync(join(a.home, "kb.config.json"), JSON.stringify({ trashDays: 7 }));
    syncNow(a);
    syncNow(b);
    writeFileSync(join(a.home, "kb.config.json"), JSON.stringify({ trashDays: 9 }));
    writeFileSync(join(b.home, "kb.config.json"), JSON.stringify({ trashDays: 14 }));
    putNote(b, { id: "only-b" });
    syncNow(a);

    const result = kb(b, ["sync", "--json"]);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ ok: false, status: "conflict", files: ["kb.config.json"] });
    expect(result.json.detail).toContain("two machines changed kb.config.json, and kb cannot merge it.");
    // The store is outside the home folder of the tests, so its path stays whole.
    expect(result.json.detail).toContain(`git -C ${b.home} rebase origin/main`);
    // Every git command of the steps names the store.
    for (const step of ["add <file>", "rebase --continue"]) expect(result.json.detail).toContain(`git -C ${b.home} ${step}`);
    expect(existsSync(join(b.home, ".git", "rebase-merge"))).toBe(false);
    expect(sh(b.home, "git", "status", "--porcelain")).toBe("");
    expect(b.find("only-b")).toBeDefined();
    const context = buildContext(b, plain()).text;
    expect(context).toContain("kb sync did not finish: two machines changed kb.config.json");
    expect(context).not.toContain("shows the detail");
    expect(kb(b, ["sync"]).code).toBe(1);

    // The steps of the message: rebase, keep what is right, continue, sync.
    Bun.spawnSync(["git", "-C", b.home, "rebase", "origin/main"], { stdout: "pipe", stderr: "pipe" });
    writeFileSync(join(b.home, "kb.config.json"), JSON.stringify({ trashDays: 14 }));
    sh(b.home, "git", "add", "kb.config.json");
    sh(b.home, "env", "GIT_EDITOR=true", "git", "rebase", "--continue");
    expect(kb(b, ["sync", "--json"]).json).toMatchObject({ ok: true, status: "ok" });
    expect(buildContext(b, plain()).text).not.toContain("kb sync did not finish");
    syncNow(a);
    expect(readFileSync(join(a.home, "kb.config.json"), "utf8")).toBe(JSON.stringify({ trashDays: 14 }));
    expect(a.find("only-b")).toBeDefined();
  });

  test("a conflict that holds a file kb cannot merge writes no copy of a note", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: "original" });
    writeFileSync(join(a.home, "kb.config.json"), JSON.stringify({ trashDays: 7 }));
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: "edit from A" });
    writeFileSync(join(a.home, "kb.config.json"), JSON.stringify({ trashDays: 9 }));
    putNote(b, { id: "same", body: "edit from B" });
    writeFileSync(join(b.home, "kb.config.json"), JSON.stringify({ trashDays: 14 }));
    syncNow(a);
    expect(syncNow(b).status).toBe("conflict");
    expect(b.notes({ trashed: true })).toEqual([]);
    expect(sh(b.home, "git", "status", "--porcelain")).toBe("");
  });

  // Git follows a move only when the moved file stays 50% like the old one. A note that one side
  // rewrote and then trashed does not, so git reports modify/delete.
  const lines = (text: string) => Array.from({ length: 40 }, (_, i) => `${text} ${i * 7} that shares nothing with the other words.`).join("\n");

  test("a note that the remote rewrote and trashed, and this machine rewrote, goes to the trash with both copies", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: lines("The original line") });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: lines("Fresh text from A"), last_verified: "2026-02-01T00:00:00Z" });
    expect(kb(a, ["trash", "same"]).code).toBe(0);
    putNote(b, { id: "same", body: lines("Newer text from B"), last_verified: "2026-03-01T00:00:00Z" });
    syncNow(a);
    const result = syncNow(b);
    expect(result.status).toBe("ok");
    expect(result.merged).toEqual([{ id: "same", copy: "same-conflict", kept: "this machine" }]);
    expect(b.notes().map((n) => n.id)).not.toContain("same");
    expect(b.find("same")).toMatchObject({ trashed: true });
    expect(b.find("same")!.body).toContain("Newer text from B");
    expect(b.find("same-conflict")).toMatchObject({ trashed: true, conflict_of: "same" });
    expect(b.find("same-conflict")!.body).toContain("Fresh text from A");
    expect(sh(b.home, "git", "status", "--porcelain")).toBe("");
    expect(syncNow(a).status).toBe("ok");
    expect(a.find("same")!.body).toContain("Newer text from B");
  });

  test("the reverse: this machine rewrote and trashed a note that the remote rewrote", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: lines("The original line") });
    syncNow(a);
    syncNow(b);
    putNote(b, { id: "same", body: lines("Fresh text from B"), last_verified: "2026-02-01T00:00:00Z" });
    expect(kb(b, ["trash", "same"]).code).toBe(0);
    putNote(a, { id: "same", body: lines("Newer text from A"), last_verified: "2026-03-01T00:00:00Z" });
    syncNow(a);
    const result = syncNow(b);
    expect(result.status).toBe("ok");
    expect(result.merged).toEqual([{ id: "same", copy: "same-conflict", kept: "the remote" }]);
    expect(b.find("same")).toMatchObject({ trashed: true });
    expect(b.find("same")!.body).toContain("Newer text from A");
    expect(b.find("same-conflict")!.body).toContain("Fresh text from B");
  });

  test("a note that one machine trashed and the other changed goes to the trash with the change", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: "original" });
    syncNow(a);
    syncNow(b);
    expect(kb(a, ["trash", "same"]).code).toBe(0);
    putNote(b, { id: "same", body: "edit from B" });
    syncNow(a);
    // git follows the move, so the edit lands in the trashed note and nothing is lost.
    expect(syncNow(b).status).toBe("ok");
    expect(b.find("same")).toMatchObject({ trashed: true, body: "edit from B" });
    expect(b.notes().map((n) => n.id)).not.toContain("same");
  });

  for (const second of ["the machine that changed it", "the machine that deleted it"]) {
    test(`a note that one machine deleted and the other changed goes to the trash with the change, when ${second} syncs second`, () => {
      const { a, b } = twoMachines();
      putNote(a, { id: "same", body: "original" });
      syncNow(a);
      syncNow(b);
      putNote(a, { id: "same", body: "edit from A" });
      expect(kb(b, ["delete", "same"]).code).toBe(0);
      const [first, last] = second === "the machine that changed it" ? [b, a] : [a, b];
      expect(syncNow(first).status).toBe("ok");
      const before = Date.now() - 1000;
      const result = syncNow(last);
      expect(result).toMatchObject({ status: "ok", deleted: ["same"] });
      expect(result.detail).toContain("`kb restore same` brings it back.");
      expect(sh(last.home, "git", "log", "-1", "--format=%s")).toBe("kb: sync: same deleted on one machine and changed on the other, so in the trash with the change");
      expect(sh(last.home, "git", "status", "--porcelain")).toBe("");
      expect(syncNow(first).status).toBe("ok");
      for (const store of [a, b]) {
        expect(store.notes()).toEqual([]);
        expect(store.find("same")).toMatchObject({ trashed: true, body: "edit from A" });
        // The 30 days of the trash start at the sync.
        expect(Date.parse(store.find("same")!.trashed_at!)).toBeGreaterThanOrEqual(before);
        const items = kb(store, ["status", "--json"]).json.items;
        expect(items.map((item: { command: string }) => item.command)).toContain("kb restore same");
      }
      expect(kb(a, ["restore", "same"]).code).toBe(0);
      expect(a.find("same")).toMatchObject({ trashed: false, body: "edit from A" });
      expect(a.find("same")!.deleted_with_edit).toBeUndefined();
      expect(kb(a, ["status"]).stdout).not.toContain("kb restore same");
    });
  }

  test("a note that one machine moved to another scope and rewrote is no delete: the change goes to the new scope", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", scope: "example/old", body: lines("The original line") });
    syncNow(a);
    syncNow(b);
    expect(kb(b, ["scope", "move", "example/old", "example/new"]).code).toBe(0);
    putNote(b, { id: "same", scope: "example/new", body: lines("Newer text from B"), last_verified: "2026-03-01T00:00:00Z" });
    putNote(a, { id: "same", scope: "example/old", body: lines("Fresh text from A"), last_verified: "2026-02-01T00:00:00Z" });
    syncNow(b);
    expect(syncNow(a).status).toBe("ok");
    expect(a.notes().map((n) => `${n.scope}/${n.id}`)).toEqual(["example/new/same"]);
    expect(a.find("same")!.body).toContain("Newer text from B");
    expect(a.notes({ trashed: true }).map((n) => `${n.scope}/${n.id}`)).toEqual(["example/new/same-conflict"]);
  });

  test("a change to a deleted note never goes into a new note that git reads as its new name", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: lines("The original line") });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: `${lines("The original line")}\nA line that A added.` });
    expect(kb(b, ["delete", "same"]).code).toBe(0);
    putNote(b, { id: "other", title: "Title of same", body: lines("The original line") });
    syncNow(b);
    expect(syncNow(a)).toMatchObject({ status: "ok", deleted: ["same"] });
    expect(a.find("other")!.body).not.toContain("A line that A added.");
    expect(a.find("same")).toMatchObject({ trashed: true });
    expect(a.find("same")!.body).toContain("A line that A added.");
  });

  test("a change to a deleted note never goes into its replacement, when a later commit rewrote the replacement", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: lines("The original line") });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: `${lines("The original line")}\nA line that A added.` });
    syncNow(a);
    // The first commit holds the delete and the like note, which git reads as a rename.
    rmSync(b.find("same")!.path!);
    putNote(b, { id: "other", title: "Title of same", body: lines("The original line") });
    b.commit("delete and replace", { all: true });
    // The second leaves so little of the like note that the two ends show no rename.
    // The last lines stay, so that A's line, added after them, would merge with no conflict.
    const later = [...lines("Later text").split("\n").slice(0, 32), ...lines("The original line").split("\n").slice(32)];
    putNote(b, { id: "other", title: "Title of same", body: later.join("\n") });
    b.commit("rewrite", { all: true });
    expect(syncNow(b)).toMatchObject({ status: "ok", deleted: ["same"] });
    expect(b.find("other")!.body).toBe(later.join("\n"));
    expect(b.find("same")).toMatchObject({ trashed: true });
    expect(b.find("same")!.body).toContain("A line that A added.");
  });

  for (const held of ["only copy", null]) {
    test(`a sync that cannot write the trash copy changes no file that git lacks, with ${held ? "a file" : "no file"} in its place`, () => {
      const { a, b } = twoMachines();
      putNote(a, { id: "same", body: "original" });
      syncNow(a);
      syncNow(b);
      putNote(a, { id: "same", body: "edited on A" });
      syncNow(a);
      expect(kb(b, ["delete", "same"]).code).toBe(0);
      // Git ignores the place, so it holds the only copy of what is there, and takes no new file.
      writeFileSync(join(b.home, ".git/info/exclude"), "trash/global/same.md\n");
      const place = join(b.home, "trash/global/same.md");
      mkdirSync(join(b.home, "trash/global"), { recursive: true });
      if (held) writeFileSync(place, held);
      expect(syncNow(b).status).not.toBe("ok");
      expect(existsSync(place) ? readFileSync(place, "utf8") : null).toBe(held);
      expect(sh(b.home, "git", "status", "--porcelain")).toBe("");
    });
  }

  /** Two machines that both hold "same" in the trash with the mark of a synced delete. */
  function markedInTrash(): { a: Store; b: Store } {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: lines("The original line") });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: `${lines("The original line")}\nA line that A added.` });
    syncNow(a);
    expect(kb(b, ["delete", "same"]).code).toBe(0);
    expect(syncNow(b)).toMatchObject({ deleted: ["same"] });
    return { a, b };
  }

  test("the mark of a synced delete stays on the note in the trash, and never goes to a conflict copy", () => {
    const { a, b } = markedInTrash();
    const trashedAt = b.find("same")!.trashed_at;
    // B then gives the trashed note a confidence of its own. A has not synced since the delete, and
    // it sets another confidence, so the two sides overlap and kb makes a copy. A's copy is verified last.
    b.writeNote({ ...b.find("same")!, confidence: "low" }, true);
    expect(syncNow(b).status).toBe("ok");
    putNote(a, { id: "same", body: lines("Newer text from A"), confidence: "high", last_verified: "2026-02-01T00:00:00Z" });
    expect(syncNow(a).status).toBe("ok");
    expect(a.find("same")).toMatchObject({ trashed: true, deleted_with_edit: true, trashed_at: trashedAt });
    expect(a.find("same")!.body).toContain("Newer text from A");
    expect(a.find("same-conflict")!.deleted_with_edit).toBeUndefined();
    expect(kb(a, ["status"]).stdout).not.toContain("kb restore same-conflict");
  });

  test("a restored and rewritten note takes no mark of a synced delete from the other machine's copy", () => {
    const { a, b } = markedInTrash();
    syncNow(a);
    expect(kb(a, ["restore", "same"]).code).toBe(0);
    putNote(a, { id: "same", body: lines("Rewritten on A") });
    b.writeNote({ ...b.find("same")!, body: lines("Newer text from B"), last_verified: "2026-02-01T00:00:00Z" }, true);
    syncNow(b);
    expect(syncNow(a).status).toBe("ok");
    expect(a.find("same")).toMatchObject({ trashed: false });
    expect(a.find("same")!.body).toContain("Newer text from B");
    expect(a.find("same")!.deleted_with_edit).toBeUndefined();
  });

  test("a rename into another note that harms no change makes no conflict copy elsewhere", () => {
    const { a, b } = twoMachines();
    const body = (first: string, last: string) => [first, ...lines("The original line").split("\n").slice(1, 39), last].join("\n");
    putNote(a, { id: "same", body: body("first", "last") });
    putNote(a, { id: "old", body: lines("Words of the old note") });
    syncNow(a);
    syncNow(b);
    // A trashes one note and edits it there. It also replaces a note that B leaves alone.
    expect(kb(a, ["trash", "same"]).code).toBe(0);
    a.writeNote({ ...a.find("same")!, body: body("first, from A", "last") }, true);
    rmSync(a.find("old")!.path!);
    putNote(a, { id: "new", body: lines("Words of the old note") });
    a.commit("replace", { all: true });
    syncNow(a);
    putNote(b, { id: "same", body: body("first", "last, from B") });
    const result = syncNow(b);
    expect(result.status).toBe("ok");
    expect(result.merged).toBeUndefined();
    expect(b.find("same")).toMatchObject({ trashed: true, body: body("first, from A", "last, from B") });
  });

  /** B holds two commits to a note that A changed too, so a sync on B must squash them. */
  function twoCommitsToSquash(second: string): { a: Store; b: Store } {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: "original" });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: "edited on A" });
    syncNow(a);
    putNote(b, { id: "same", body: "edited on B" });
    b.commit("first", { all: true });
    b.writeNote({ ...b.find("same")!, body: second }, false);
    b.commit("second", { all: true });
    return { a, b };
  }

  test("a sync whose squash cannot commit leaves the local commits as they were", () => {
    const { b } = twoCommitsToSquash("edited on B again");
    const head = sh(b.home, "git", "rev-parse", "HEAD");
    writeFileSync(join(b.home, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(syncNow(b).status).toBe("conflict");
    expect(sh(b.home, "git", "rev-parse", "HEAD")).toBe(head);
  });

  test("a sync whose local commits undo each other still takes the other machine's change", () => {
    const { a, b } = twoCommitsToSquash("original");
    expect(syncNow(b).status).toBe("ok");
    expect(b.find("same")!.body).toBe("edited on A");
    // Nothing of B is left to send, so no empty commit reaches the remote.
    expect(sh(b.home, "git", "rev-parse", "HEAD")).toBe(sh(a.home, "git", "rev-parse", "HEAD"));
  });

  /** A deleted "same" it. B moved it to another scope and rewrote it. A has synced. */
  function deletedAgainstMoved(): { a: Store; b: Store } {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", scope: "example/old", body: lines("The original line") });
    syncNow(a);
    syncNow(b);
    expect(kb(a, ["delete", "same"]).code).toBe(0);
    expect(kb(b, ["scope", "move", "example/old", "example/new"]).code).toBe(0);
    putNote(b, { id: "same", scope: "example/new", body: lines("Newer text from B") });
    b.commit("rewrite", { all: true });
    syncNow(a);
    return { a, b };
  }

  test("a file in the place of the trash copy is never written over, also after a sync committed it", () => {
    const { b } = deletedAgainstMoved();
    const place = join(b.home, "trash/example/new/same.md");
    mkdirSync(join(b.home, "trash/example/new"), { recursive: true });
    writeFileSync(place, "only copy");
    const result = syncNow(b);
    expect(result.status).toBe("error");
    expect(result.detail).toContain("a file is at");
    expect(readFileSync(place, "utf8")).toBe("only copy");
    rmSync(place);
    expect(syncNow(b)).toMatchObject({ status: "ok", deleted: ["same"] });
  });

  /** A hook that refuses the commit of a trash move, and no other. Returns its path. */
  function refuseTrashCommit(store: Store, first = ":"): string {
    const hook = join(store.home, ".git/hooks/commit-msg");
    writeFileSync(hook, `#!/bin/sh\ngrep -q "so in the trash" "$1" || exit 0\n${first}\nexit 1\n`, { mode: 0o755 });
    return hook;
  }

  test("a trash move that cannot commit gives a plain error, with no steps that would bring the note back", () => {
    const { b } = deletedAgainstMoved();
    const head = sh(b.home, "git", "rev-parse", "HEAD");
    const hook = refuseTrashCommit(b);
    const result = syncNow(b);
    expect(result.status).toBe("error");
    expect(result.detail).toContain("could not commit the trash move");
    expect(result.detail).not.toContain("rebase");
    expect(sh(b.home, "git", "rev-parse", "HEAD")).toBe(head);
    rmSync(hook);
    expect(syncNow(b)).toMatchObject({ status: "ok", deleted: ["same"] });
  });

  test("a rebase that cannot be taken back after a failed trash move is named, with the command that does it", () => {
    const { a, b } = deletedAgainstMoved();
    putNote(a, { id: "bystander" });
    syncNow(a);
    const head = sh(b.home, "git", "rev-parse", "HEAD");
    // The hook changes a file that the rebase brought, so git refuses to reset over it.
    refuseTrashCommit(b, "echo more >> notes/global/bystander.md");
    const result = syncNow(b);
    expect(result.status).toBe("error");
    expect(result.detail).toContain(`reset --keep ${head.trim()}`);
  });

  test("the rename check sees as many renames as the rebase, whatever git's rename limit for a diff is", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: lines("The original line") });
    putNote(a, { id: "spare", body: lines("Words of the spare note") });
    syncNow(a);
    syncNow(b);
    // Above the limit, git looks for no rename of a changed file. The merge of a rebase has its own limit.
    sh(a.home, "git", "config", "diff.renameLimit", "1");
    sh(a.home, "git", "config", "merge.renameLimit", "7000");
    putNote(a, { id: "same", body: `${lines("The original line")}\nA line that A added.` });
    rmSync(b.find("same")!.path!);
    rmSync(b.find("spare")!.path!);
    putNote(b, { id: "other", title: "Title of same", body: lines("The original line") });
    putNote(b, { id: "extra", title: "Title of spare", body: lines("Words of the spare note") });
    syncNow(b);
    expect(syncNow(a)).toMatchObject({ status: "ok", deleted: ["same"] });
    expect(a.find("other")!.body).not.toContain("A line that A added.");
  });

  /** The text with one line replaced. */
  const withLine = (text: string, index: number, to: string) => text.split("\n").map((line, i) => (i === index ? to : line)).join("\n");
  /** Run work as one machine: its own git identity and its own clock, so two machines never make one commit by chance. */
  function asMachine<T>(name: string, at: string, work: () => T): T {
    const keys = ["GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"];
    const saved = keys.map((key) => process.env[key]);
    Object.assign(process.env, { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: `${name}@example.com`, GIT_COMMITTER_EMAIL: `${name}@example.com`, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
    try {
      return work();
    } finally {
      keys.forEach((key, i) => (saved[i] === undefined ? delete process.env[key] : (process.env[key] = saved[i])));
    }
  }
  const bothSyncs = ["the machine that verified", "the machine that edited"];
  const trashOrders = ["the machine that trashed first", "the machine that trashed last"];

  for (const second of bothSyncs) {
    test(`a check on one machine and an edit of the body on the other make one note, with no copy, when ${second} syncs second`, () => {
      const { a, b } = twoMachines();
      putNote(a, { id: "same", body: lines("The original line"), last_verified: "2026-01-01T00:00:00Z" });
      syncNow(a);
      syncNow(b);
      expect(kb(a, ["verify", "same"]).code).toBe(0);
      const verified = a.find("same")!.last_verified;
      const edited = withLine(lines("The original line"), 30, "Line changed on B");
      putNote(b, { id: "same", body: edited, last_verified: "2026-02-01T00:00:00Z" });
      const [first, last] = second === bothSyncs[0] ? [b, a] : [a, b];
      expect(syncNow(first).status).toBe("ok");
      const result = syncNow(last);
      expect(result).toMatchObject({ status: "ok", combined: ["same"] });
      expect(result.merged).toBeUndefined();
      expect(result.detail).toContain("merged both changes of same");
      expect(syncNow(first).status).toBe("ok");
      for (const store of [a, b]) {
        expect(store.notes({ trashed: true })).toEqual([]);
        expect(store.find("same")).toMatchObject({ trashed: false, body: edited, last_verified: verified });
        expect(kb(store, ["status"]).stdout).not.toContain("kb restore same");
      }
      // The same file on both machines, whatever the order.
      expect(readFileSync(a.find("same")!.path!, "utf8")).toBe(readFileSync(b.find("same")!.path!, "utf8"));
      expect(sh(last.home, "git", "log", "-5", "--format=%s")).toContain("kb: sync: merged both changes of same");
    });
  }

  for (const second of bothSyncs) {
    test(`a note that one machine confirmed and the other changed stays unconfirmed, when ${second} syncs second`, () => {
      const { a, b } = twoMachines();
      putNote(a, { id: "same", body: lines("The original line"), last_verified: "2026-01-01T00:00:00Z", unconfirmed: true, unconfirmed_by: "session-1" });
      syncNow(a);
      syncNow(b);
      expect(kb(a, ["verify", "same"]).code).toBe(0);
      expect(a.find("same")!.unconfirmed).toBeUndefined();
      // The other machine adds a line by itself. No person read it.
      const edited = withLine(lines("The original line"), 30, "Line written by a session on B");
      putNote(b, { id: "same", body: edited, last_verified: "2026-02-01T00:00:00Z", unconfirmed: true, unconfirmed_by: "session-1" });
      const [first, last] = second === bothSyncs[0] ? [b, a] : [a, b];
      expect(syncNow(first).status).toBe("ok");
      expect(syncNow(last)).toMatchObject({ status: "ok", combined: ["same"] });
      expect(syncNow(first).status).toBe("ok");
      for (const store of [a, b]) expect(store.find("same")).toMatchObject({ body: edited, unconfirmed: true, unconfirmed_by: "session-1" });
      expect(readFileSync(a.find("same")!.path!, "utf8")).toBe(readFileSync(b.find("same")!.path!, "utf8"));
    });
  }

  test("two edits of one line of a note still make a conflict copy, and the rest is as before", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: lines("The original line"), last_verified: "2026-01-01T00:00:00Z" });
    syncNow(a);
    syncNow(b);
    putNote(a, { id: "same", body: withLine(lines("The original line"), 3, "Line from A"), last_verified: "2026-02-01T00:00:00Z" });
    putNote(b, { id: "same", body: withLine(lines("The original line"), 3, "Line from B"), last_verified: "2026-03-01T00:00:00Z" });
    syncNow(a);
    const result = syncNow(b);
    expect(result.merged).toEqual([{ id: "same", copy: "same-conflict", kept: "this machine" }]);
    expect(result.combined).toBeUndefined();
    expect(b.find("same")!.body).toContain("Line from B");
    expect(b.find("same-conflict")!.body).toContain("Line from A");
  });

  for (const second of trashOrders) {
    test(`a note that both machines trashed, with text that merges, stays one note in the trash, when ${second} syncs second`, () => {
      const { a, b } = twoMachines();
      putNote(a, { id: "same", body: lines("The original line") });
      syncNow(a);
      syncNow(b);
      // Two weekly audits trash the note at two times, and each also changes a line.
      const trash = (store: Store, line: number, at: string) =>
        asMachine(store === a ? "machine-a" : "machine-b", at, () => {
          expect(kb(store, ["trash", "same"]).code).toBe(0);
          store.writeNote({ ...store.find("same")!, body: withLine(lines("The original line"), line, `Line ${line} changed`), trashed_at: at }, true);
        });
      trash(a, 3, "2026-02-01T00:00:00Z");
      trash(b, 30, "2026-03-01T00:00:00Z");
      const [first, last] = second === trashOrders[0] ? [b, a] : [a, b];
      const sync = (store: Store) => asMachine(store === a ? "machine-a" : "machine-b", store === a ? "2026-02-02T00:00:00Z" : "2026-03-02T00:00:00Z", () => syncNow(store));
      expect(sync(first).status).toBe("ok");
      const result = sync(last);
      expect(result).toMatchObject({ status: "ok", combined: ["same"] });
      expect(sync(first).status).toBe("ok");
      for (const store of [a, b]) {
        expect(store.notes()).toEqual([]);
        expect(store.notes({ trashed: true }).map((n) => n.id)).toEqual(["same"]);
        const note = store.find("same")!;
        // The later time keeps it in the trash the longer, so a note that one machine trashed late is not cleared early.
        expect(note.trashed_at).toBe("2026-03-01T00:00:00Z");
        expect(note.body).toContain("Line 3 changed");
        expect(note.body).toContain("Line 30 changed");
      }
      expect(readFileSync(a.find("same")!.path!, "utf8")).toBe(readFileSync(b.find("same")!.path!, "utf8"));
    });
  }

  for (const second of trashOrders) {
    test(`a note that both machines trashed, where git cannot pair one move as a rename, still merges, when ${second} syncs second`, () => {
      const { a, b } = twoMachines();
      putNote(a, { id: "same", body: lines("The original line") });
      syncNow(a);
      syncNow(b);
      // Machine A rewrites most of the body, so git sees no rename. Machine B changes one line.
      const rewritten = lines("The original line").split("\n").map((line, i) => (i < 30 ? `Rewritten line ${i}, a text of its own.` : line)).join("\n");
      const trash = (store: Store, body: string, at: string) =>
        asMachine(store === a ? "machine-a" : "machine-b", at, () => {
          expect(kb(store, ["trash", "same"]).code).toBe(0);
          store.writeNote({ ...store.find("same")!, body, trashed_at: at }, true);
        });
      trash(a, rewritten, "2026-02-01T00:00:00Z");
      trash(b, withLine(lines("The original line"), 38, "Line 38 changed"), "2026-03-01T00:00:00Z");
      const sync = (store: Store) => asMachine(store === a ? "machine-a" : "machine-b", store === a ? "2026-02-02T00:00:00Z" : "2026-03-02T00:00:00Z", () => syncNow(store));
      const [first, last] = second === trashOrders[0] ? [b, a] : [a, b];
      expect(sync(first).status).toBe("ok");
      expect(sync(last)).toMatchObject({ status: "ok", combined: ["same"] });
      expect(sync(first).status).toBe("ok");
      for (const store of [a, b]) {
        expect(store.notes({ trashed: true }).map((n) => n.id)).toEqual(["same"]);
        const note = store.find("same")!;
        expect(note.body).toContain("Rewritten line 29");
        expect(note.body).toContain("Line 38 changed");
      }
      expect(readFileSync(a.find("same")!.path!, "utf8")).toBe(readFileSync(b.find("same")!.path!, "utf8"));
    });
  }

  test("a note that one machine restored while the other emptied the trash stays restored", () => {
    const { a, b } = twoMachines();
    putNote(a, { id: "same", body: "original" });
    expect(kb(a, ["trash", "same"]).code).toBe(0);
    syncNow(a);
    syncNow(b);
    expect(kb(b, ["empty-trash"]).code).toBe(0);
    syncNow(b);
    expect(kb(a, ["restore", "same"]).code).toBe(0);
    expect(syncNow(a).status).toBe("ok");
    expect(a.find("same")).toMatchObject({ trashed: false, body: "original" });
  });

  const orders = ["the machine that moved it", "the machine that deleted it"];
  for (const second of orders) {
    test(`a deleted note that the other machine moved to another scope and rewrote does not come back, when ${second} syncs second`, () => {
      const { a, b } = twoMachines();
      putNote(a, { id: "same", scope: "example/old", body: lines("The original line") });
      syncNow(a);
      syncNow(b);
      expect(kb(a, ["delete", "same"]).code).toBe(0);
      expect(kb(b, ["scope", "move", "example/old", "example/new"]).code).toBe(0);
      putNote(b, { id: "same", scope: "example/new", body: lines("Newer text from B") });
      const [first, last] = second === orders[0] ? [a, b] : [b, a];
      expect(syncNow(first).status).toBe("ok");
      expect(syncNow(last)).toMatchObject({ status: "ok", deleted: ["same"] });
      expect(sh(last.home, "git", "status", "--porcelain")).toBe("");
      expect(syncNow(first).status).toBe("ok");
      for (const store of [a, b]) {
        expect(store.notes()).toEqual([]);
        expect(store.find("same")).toMatchObject({ scope: "example/new", trashed: true, deleted_with_edit: true });
        expect(store.find("same")!.body).toContain("Newer text from B");
        expect(kb(store, ["status"]).stdout).toContain("kb restore same");
      }
    });
  }
});
