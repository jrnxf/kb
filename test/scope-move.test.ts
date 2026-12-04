import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { proposeAudit } from "../cli/audit.ts";
import { movedHint } from "../cli/context.ts";
import type { Store } from "../cli/store.ts";
import { MAIN, kb, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

const OLD = "app";
const NEW = "example.com/team/app";
/** A day ago, so the 30 days in the trash never run out before the test does. */
const TRASHED_AT = new Date(Date.now() - 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A store in git with two notes of a repo that had no remote, one of them in the trash. */
function setup(): Store {
  const store = tempStore();
  sh(store.home, "git", "init", "-q", "-b", "main");
  putNote(store, { id: "warm-cache", scope: OLD });
  putNote(store, { id: "old-idea", scope: OLD, trashed_at: TRASHED_AT }, true);
  putNote(store, { id: "other", scope: "example.com/team/web" });
  sh(store.home, "git", "add", "-A");
  sh(store.home, "git", "commit", "-q", "-m", "base");
  return store;
}

const log = (store: Store) => sh(store.home, "git", "log", "--format=%s").split("\n");

describe("kb scope move", () => {
  test("gives every note of the scope, also in the trash, the new scope in one commit", () => {
    const store = setup();
    const r = kb(store, ["scope", "move", OLD, NEW]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`moved 1 note and 1 in the trash from ${OLD} to ${NEW}: warm-cache, old-idea (trash)`);
    const active = store.notes().find((n) => n.id === "warm-cache")!;
    const trashed = store.notes({ trashed: true }).find((n) => n.id === "old-idea")!;
    expect(active.scope).toBe(NEW);
    expect(active.path).toBe(join(store.home, "notes", NEW, "warm-cache.md"));
    expect(trashed.scope).toBe(NEW);
    expect(trashed.trashed_at).toBe(TRASHED_AT);
    expect(readFileSync(trashed.path, "utf8")).toContain(`scope: ${NEW}\n`);
    // The old folders are gone, and the note of another repo did not move.
    expect(existsSync(join(store.home, "notes", OLD))).toBe(false);
    expect(existsSync(join(store.home, "trash", OLD))).toBe(false);
    expect(store.notes().find((n) => n.id === "other")!.scope).toBe("example.com/team/web");
    expect(log(store)).toEqual([`kb: move the scope ${OLD} to ${NEW} (2)`, "base"]);
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
  });

  test("with --dry-run says what would move and writes nothing", () => {
    const store = setup();
    const r = kb(store, ["scope", "move", OLD, NEW, "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json).toEqual({ from: OLD, to: NEW, notes: ["warm-cache"], trashed: ["old-idea"], dryRun: true });
    expect(kb(store, ["scope", "move", OLD, NEW, "--dry-run"]).stdout).toContain("would move 1 note and 1 in the trash");
    expect(store.notes().find((n) => n.id === "warm-cache")!.scope).toBe(OLD);
    expect(log(store)).toEqual(["base"]);
  });

  test("refuses to overwrite a note of the new scope, and moves nothing", () => {
    const store = setup();
    putNote(store, { id: "old-idea", scope: NEW });
    const r = kb(store, ["scope", "move", OLD, NEW]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`cannot move old-idea: ${NEW} has a note with that id. Nothing moved.`);
    expect(store.notes().find((n) => n.id === "warm-cache")!.scope).toBe(OLD);
    expect(store.notes({ trashed: true }).find((n) => n.id === "old-idea")!.scope).toBe(OLD);
  });

  test("refuses global, the same scope, a scope with no notes and a scope that is not a repo id", () => {
    const store = setup();
    expect(kb(store, ["scope", "move", "global", NEW]).stderr).toContain('"global" has no repo id to move');
    expect(kb(store, ["scope", "move", OLD, "global"]).stderr).toContain("cannot make notes global");
    expect(kb(store, ["scope", "move", OLD, OLD]).stderr).toContain("is the scope already");
    expect(kb(store, ["scope", "move", "nothing-here", NEW]).stderr).toContain('no notes have the scope "nothing-here"');
    expect(kb(store, ["scope", "move", OLD, "../escape"]).stderr).toContain("is not a repo id");
    expect(kb(store, ["scope", "move", OLD]).stderr).toContain("usage: kb scope move");
    expect(log(store)).toEqual(["base"]);
  });

  test("kb scope with no subcommand still prints the scope", () => {
    const store = setup();
    const dir = tempRepo({ remote: "https://example.com/team/app.git" });
    expect(kb(store, ["scope"], { cwd: dir }).stdout.trim()).toBe(NEW);
  });
});

describe("kb status in a repo with no notes", () => {
  test("lists a scope of the same repo name that has notes, with the move, until the move runs", () => {
    const store = setup();
    const dir = tempRepo({ remote: "https://example.com/team/app.git" });
    const before = kb(store, ["status"], { cwd: dir }).stdout;
    expect(before).toContain(`No note has the scope ${NEW}, but ${OLD} has 1 note and the same repo name.`);
    expect(before).toContain(`do it: kb scope move ${OLD} ${NEW} --dry-run`);
    // The context carries no sentence about it: the agent has nothing to say.
    expect(kb(store, ["context"], { cwd: dir }).stdout).not.toContain("No note has the scope");
    // The item does not go away by being shown. The move takes it away.
    expect(kb(store, ["status"], { cwd: dir }).stdout).toContain("No note has the scope");
    kb(store, ["scope", "move", OLD, NEW]);
    const after = kb(store, ["status"], { cwd: dir }).stdout;
    expect(after).not.toContain("No note has the scope");
    expect(kb(store, ["context"], { cwd: dir }).stdout).toContain("warm-cache");
  });

  test("a dismissed pair is not listed again, the dry run says it is a preview, and the notes stay", () => {
    const store = setup();
    const dir = tempRepo({ remote: "https://example.com/team/app.git" });
    expect(kb(store, ["scope", "move", OLD, NEW, "--dry-run"]).stdout).toStartWith("preview: would move");
    expect(kb(store, ["status"], { cwd: dir }).stdout).toContain("(a preview that writes nothing). For another repo of the same name: kb scope dismiss");
    expect(kb(store, ["scope", "dismiss", OLD]).stderr).toContain("usage: kb scope dismiss");
    expect(kb(store, ["scope", "dismiss", OLD, NEW]).code).toBe(0);
    expect(kb(store, ["status"], { cwd: dir }).stdout).not.toContain("No note has the scope");
    expect(store.find("warm-cache")!.scope).toBe(OLD);
    // The pair is the key: the same old scope for another new one is still listed.
    const other = tempRepo({ remote: "https://example.com/fork/app.git" });
    expect(kb(store, ["status"], { cwd: other }).stdout).toContain("No note has the scope example.com/fork/app");
  });

  test("kb scope dismiss writes, so it has no --dry-run, and it checks both ids before it writes anything", () => {
    const store = setup();
    const dir = tempRepo({ remote: "https://example.com/team/app.git" });
    const shown = () => kb(store, ["status"], { cwd: dir }).stdout.includes("No note has the scope");
    // A preview flag that writes would break its word.
    expect(kb(store, ["scope", "dismiss", OLD, NEW, "--dry-run"]).code).not.toBe(0);
    expect(shown()).toBe(true);
    // The same checks as a move: "global" has no repo id, the ids differ, the new one is a repo id, the old one has notes.
    for (const [from, to, why] of [["global", "global", "has no repo id"], [OLD, "global", "cannot make notes global"], [OLD, OLD, "is the scope already"], [OLD, "Not A Repo", "is not a repo id"], ["nobody/none", NEW, "no notes have the scope"]]) {
      const r = kb(store, ["scope", "dismiss", from!, to!]);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain(why!);
    }
    expect(shown()).toBe(true);
    // No store: the command does not make one.
    const none = join(tempDir(), "no-store");
    expect(kb(none, ["scope", "dismiss", OLD, NEW]).code).not.toBe(0);
    expect(existsSync(none)).toBe(false);
  });

  test("dismissals that run together are all kept", async () => {
    const store = setup();
    const dir = tempRepo({ remote: "https://example.com/team/app.git" });
    const olds = [OLD, ...Array.from({ length: 12 }, (_, i) => `example.com/org${i}/app`)];
    for (const [i, scope] of olds.entries()) if (scope !== OLD) putNote(store, { id: `n${i}`, scope });
    // The item names one old scope at a time, so it is gone only when every pair is dismissed.
    const runs = olds.map((from) => Bun.spawn([process.execPath, MAIN, "scope", "dismiss", from, NEW], { env: { ...process.env, KB_HOME: store.home }, stdout: "pipe", stderr: "pipe" }));
    expect(await Promise.all(runs.map((run) => run.exited))).toEqual(olds.map(() => 0));
    const status = kb(store, ["status"], { cwd: dir }).stdout;
    expect(status).not.toContain("No note has the scope");
  });

  test("says nothing when the repo has notes, or no scope has its name", () => {
    const store = setup();
    const notes = store.notes();
    expect(movedHint(notes, OLD)).toBeNull();
    expect(movedHint(notes, "example.com/team/api")).toBeNull();
    expect(movedHint(notes, "global")).toBeNull();
    expect(movedHint(notes, "example.com/fork/web")).toEqual({ from: "example.com/team/web", notes: 1, also: [] });
  });
});

describe("kb scope move, safety", () => {
  test("a write that fails halfway leaves the old scope whole and no new file", () => {
    const store = setup();
    // A file where the trash folder of the new scope belongs: the second write fails after the first worked.
    mkdirSync(join(store.home, "trash", "example.com", "team"), { recursive: true });
    writeFileSync(join(store.home, "trash", "example.com", "team", "app"), "in the way");
    const r = kb(store, ["scope", "move", OLD, NEW]);
    expect(r.code).toBe(1);
    expect(existsSync(join(store.home, "notes", NEW))).toBe(false);
    expect(store.notes().find((n) => n.id === "warm-cache")!.scope).toBe(OLD);
    expect(store.notes({ trashed: true }).find((n) => n.id === "old-idea")!.scope).toBe(OLD);
    expect(log(store)).toEqual(["base"]);
  });

  test("refuses while an audit of the scope has picks open", () => {
    const store = setup();
    proposeAudit(store, { items: [{ id: "warm-cache", action: "keep", why: "x" }] }, { scope: OLD, root: null, head: "abc1234" });
    const r = kb(store, ["scope", "move", OLD, NEW]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${OLD} has an audit with picks still open`);
    expect(store.notes().find((n) => n.id === "warm-cache")!.scope).toBe(OLD);
  });

  test("the checkout of the old scope goes to the new one", () => {
    const store = setup();
    const dir = tempRepo();
    mkdirSync(store.statePath("."), { recursive: true });
    writeFileSync(store.statePath("repos.json"), JSON.stringify({ [OLD]: dir, "example.com/team/web": dir }));
    expect(kb(store, ["scope", "move", OLD, NEW]).code).toBe(0);
    expect(JSON.parse(readFileSync(store.statePath("repos.json"), "utf8"))).toEqual({ [NEW]: dir, "example.com/team/web": dir });
  });
});

describe("the moved hint, direction and stop", () => {
  test("never suggests a move away from a remote scope, or to a scope with no remote", () => {
    const store = setup();
    putNote(store, { id: "n", scope: NEW });
    const notes = store.notes();
    // A scratch dir named app has the bare scope. The real repo's notes must stay.
    expect(movedHint(notes.filter((n) => n.scope !== OLD), OLD)).toBeNull();
    expect(movedHint(notes.filter((n) => n.scope !== NEW && n.scope !== OLD), OLD)).toBeNull();
  });

  test("does not name a scope that another checkout uses", () => {
    const store = setup();
    const here = tempRepo({ remote: "https://example.com/team/app.git" });
    const there = tempRepo();
    mkdirSync(store.statePath("."), { recursive: true });
    writeFileSync(store.statePath("repos.json"), JSON.stringify({ [OLD]: there }));
    expect(kb(store, ["status"], { cwd: here }).stdout).not.toContain("No note has the scope");
  });

  test("does not count a promoted note", () => {
    const store = setup();
    putNote(store, { id: "gone", scope: "example.com/team/old", promoted_to: "CLAUDE.md" });
    expect(movedHint(store.notes(), "example.com/fork/old")).toBeNull();
  });
});
