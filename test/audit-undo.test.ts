import { describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyAudit, auditData, proposeAudit, readAudit } from "../cli/audit.ts";
import { undoAudit, undoText } from "../cli/audit-undo.ts";
import { readLog } from "../cli/log.ts";
import { moveNotes, updateNote } from "../cli/write.ts";
import type { RepoInfo } from "../cli/scope.ts";
import type { Store } from "../cli/store.ts";
import { kb, machineConfig, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

const GLOBAL = { scope: null, root: null, head: null } as unknown as RepoInfo;
// No newline at the end: Apply adds one, and the undo must give the file its bytes back.
const RULES = "# Rules\n\n## Style\n\n- Never use the em dash.";

function setup() {
  const store = tempStore();
  sh(store.home, "git", "init", "-q", "-b", "main");
  for (const id of ["a", "b", "c", "d", "e"]) putNote(store, { id, kind: "convention", body: `body of ${id}` });
  const file = join(tempDir(), "CLAUDE.md");
  writeFileSync(file, RULES);
  machineConfig(store, { globalInstructions: file, sync: false });
  sh(store.home, "git", "add", "-A");
  sh(store.home, "git", "commit", "-q", "-m", "init");
  const items = [
    { id: "a", action: "rewrite", why: "x", body: "the new body of a" },
    { id: "b", action: "trash", why: "x" },
    { id: "c", action: "promote", why: "x", rule: "- Keep sentences short.", section: "Style" },
    { id: "d", action: "promote", why: "x", rule: "- Prefer plain words.", section: "Writing" },
    { id: "e", action: "keep", why: "x", checked: true },
  ];
  proposeAudit(store, { items }, GLOBAL);
  const picks = items.map(({ id, action }) => ({ id, action }));
  return { store, file, picks };
}

/** Every file of the notes and the trash, with its bytes, and the instruction file. */
function snapshot(store: Store, file: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else hash.update(path).update(readFileSync(path));
    }
  };
  for (const dir of ["notes", "trash"]) if (existsSync(join(store.home, dir))) walk(join(store.home, dir));
  return hash.update(existsSync(file) ? (statSync(file).isFile() ? readFileSync(file) : "<directory>") : "<none>").digest("hex");
}

describe("kb audit undo", () => {
  test("puts the notes, the trash and the instruction file back byte for byte, and a second undo has nothing to take back", () => {
    const { store, file, picks } = setup();
    const before = snapshot(store, file);
    const result = applyAudit(store, "global", { picks });
    expect(result.undoable).toBe(true);
    expect(snapshot(store, file)).not.toBe(before);

    const outcome = undoAudit(store, "global");
    expect(outcome.status).toBe("undone");
    expect(snapshot(store, file)).toBe(before);
    // The undo is a commit of its own, so it can be undone too.
    expect(sh(store.home, "git", "log", "-1", "--format=%s")).toBe("kb: undo the apply of the audit of global");
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(existsSync(join(store.home, "trash/global"))).toBe(false);
    expect(auditData(store, "global").result).toMatchObject({ undoable: false, undone: { notes: expect.arrayContaining(["a", "b", "c", "d", "e"]) } });

    const again = undoAudit(store, "global");
    expect(again).toMatchObject({ status: "nothing", reason: expect.stringContaining("taken back") });
    expect(sh(store.home, "git", "rev-list", "--count", "HEAD")).toBe("3");
  });

  test("an Apply that changed no note has nothing to undo", () => {
    const { store } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "keep", why: "x" }] }, GLOBAL);
    applyAudit(store, "global", { picks: [{ id: "a", action: "keep" }] });
    expect(undoAudit(store, "global")).toMatchObject({ status: "nothing", reason: expect.stringContaining("changed no note") });
  });

  test("a sync that squashes the Apply into one commit, a later commit and a new proposal do not stop the undo", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    putNote(store, { id: "later", kind: "convention", body: "added after the Apply" });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "later");
    // A sync that succeeds can squash the local commits into one, and the Apply marker is gone.
    sh(store.home, "git", "reset", "-q", "--soft", "HEAD~2");
    sh(store.home, "git", "commit", "-q", "-m", "kb: sync");
    putNote(store, { id: "x1", kind: "convention", body: "x1" });
    proposeAudit(store, { items: [{ id: "x1", action: "keep", why: "x" }] }, GLOBAL);
    expect(readAudit(store, "global")!.result).toBeUndefined();

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("later")).toBeDefined();
    expect(store.find("b")!.trashed).toBeFalsy();
    expect(store.find("a")!.body.trim()).toBe("body of a");
    expect(readFileSync(file, "utf8")).toBe(RULES);
  });

  test("a commit of another machine with the same marker in its message is not taken for the Apply", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const message = sh(store.home, "git", "log", "-1", "--format=%B");
    // A sync rebase gives the Apply commit a new id. The other machine applied in the same second.
    sh(store.home, "git", "commit", "-q", "--amend", "--no-edit", "--reset-author", "--date=2027-01-01T00:00:00Z");
    putNote(store, { id: "e", kind: "convention", body: "the other machine wrote this" });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", message);

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("e")!.body.trim()).toBe("the other machine wrote this");
    expect(store.find("a")!.body.trim()).toBe("body of a");
    expect(store.find("b")!.trashed).toBeFalsy();
  });

  test("an Apply stops at a note with a change that is not committed, so the undo cannot lose it", () => {
    const { store, picks } = setup();
    const path = join(store.home, "notes/global/a.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("body of a", "body of a, edited by hand"));
    proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body: "the new body of a" }] }, GLOBAL);
    expect(() => applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }] })).toThrow(/notes\/global\/a\.md.*not committed/);
    expect(readFileSync(path, "utf8")).toContain("edited by hand");
    expect(picks.length).toBe(5);
  });

  test("a note the user trashed after the Apply stays in the trash, with the commit made and the receipt used once", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    moveNotes(store, ["a"], true);
    const count = Number(sh(store.home, "git", "rev-list", "--count", "HEAD"));

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("a")!.trashed).toBe(true);
    expect(store.find("a")!.body.trim()).toBe("body of a");
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(Number(sh(store.home, "git", "rev-list", "--count", "HEAD"))).toBe(count + 1);
    expect(undoAudit(store, "global").status).toBe("nothing");
  });

  test("a promoted note the user trashed after the Apply stays in the trash without the promote mark", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    moveNotes(store, ["c"], true);

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("c")!.trashed).toBe(true);
    expect(store.find("c")!.promoted_to).toBeUndefined();
  });

  test("a note the Apply trashed, that the user restored and trashed again, comes back with no trash time", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    moveNotes(store, ["b"], false);
    setSystemTime(new Date(Date.now() + 86_400_000));
    try {
      moveNotes(store, ["b"], true);
    } finally {
      setSystemTime();
    }

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("b")!.trashed).toBeFalsy();
    expect(store.find("b")!.trashed_at).toBeUndefined();
  });

  test("a note whose trash time ran out comes back from the receipt", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    rmSync(join(store.home, "trash/global/b.md"));
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "clear the trash");

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("b")!.trashed).toBeFalsy();
    expect(store.find("b")!.body.trim()).toBe("body of b");
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
  });

  test("a commit that a hook refuses puts every file back and keeps the receipt", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const applied = snapshot(store, file);
    const hook = join(store.home, ".git/hooks/pre-commit");
    mkdirSync(join(store.home, ".git/hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho refused by the hook >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const head = sh(store.home, "git", "rev-parse", "HEAD");

    expect(() => undoAudit(store, "global")).toThrow(/refused the commit[\s\S]*refused by the hook[\s\S]*Nothing changed/);
    expect(snapshot(store, file)).toBe(applied);
    expect(sh(store.home, "git", "rev-parse", "HEAD")).toBe(head);
    expect(sh(store.home, "git", "diff", "--cached", "--name-only")).toBe("");
    expect(readAudit(store, "global")!.applied!.undone).toBeUndefined();

    rmSync(hook);
    expect(undoAudit(store, "global").status).toBe("undone");
  });

  test("an instruction path that is a directory stops the undo before the first note changes", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    rmSync(file);
    mkdirSync(file);
    const applied = snapshot(store, file);

    expect(() => undoAudit(store, "global")).toThrow(/is not a file now.*Nothing changed/);
    expect(snapshot(store, file)).toBe(applied);
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(readAudit(store, "global")!.applied!.undone).toBeUndefined();
  });

  test("after a new proposal, the undo still counts the notes and logs their restore and update", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    proposeAudit(store, { items: [{ id: "e", action: "keep", why: "x" }] }, GLOBAL);
    const start = readLog(store).length;

    const outcome = undoAudit(store, "global");
    expect(undoText(outcome)).toContain("5 notes are as they were");
    const writes = readLog(store).slice(start).filter((event) => event.ev === "write");
    expect(writes.filter((event) => event.op === "restore").map((event) => event.note)).toEqual(["b"]);
    expect(writes.filter((event) => event.op === "update").map((event) => event.note).sort()).toEqual(["a", "c", "d", "e"]);
  });

  test("a later edit that overlaps stops the undo, and no file, index entry or unrelated change moves", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    putNote(store, { id: "a", kind: "convention", body: "someone else wrote this later" });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "edit a");
    // Work of the user that is not part of the undo: a new file that is staged and then edited again.
    writeFileSync(join(store.home, "scratch.md"), "one\n");
    sh(store.home, "git", "add", "scratch.md");
    writeFileSync(join(store.home, "scratch.md"), "one\ntwo\n");
    const mid = snapshot(store, file);
    const head = sh(store.home, "git", "rev-parse", "HEAD");
    const status = sh(store.home, "git", "status", "--porcelain");

    expect(() => undoAudit(store, "global")).toThrow(/a changed after the Apply.*overlap.*Nothing changed/);
    expect(snapshot(store, file)).toBe(mid);
    expect(sh(store.home, "git", "rev-parse", "HEAD")).toBe(head);
    expect(sh(store.home, "git", "status", "--porcelain")).toBe(status);
    expect(status).toBe("AM scratch.md");
    expect(readFileSync(file, "utf8")).toContain("Keep sentences short.");
    expect(readAudit(store, "global")!.applied!.undone).toBeUndefined();
  });

  test("a later kb write in another part of a note merges, and the note keeps the later check", () => {
    const { store, picks } = setup();
    // The Apply and the later writes each give the note another time of its last check.
    setSystemTime(new Date(Date.now() - 60_000));
    applyAudit(store, "global", { picks });
    setSystemTime();
    // Both write the check lines of the note, which the Apply wrote too.
    expect(kb(store, ["verify", "a"]).code).toBe(0);
    setSystemTime(new Date(Date.now() + 60_000));
    updateNote(store, { id: "a", title: "A title from later" }, GLOBAL);
    setSystemTime();
    const later = store.find("a")!;

    expect(undoAudit(store, "global").status).toBe("undone");
    const a = store.find("a")!;
    expect(a.body.trim()).toBe("body of a");
    expect(a.title).toBe("A title from later");
    expect(a.last_verified).toBe(later.last_verified);
    expect(store.find("b")!.trashed).toBeFalsy();
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
  });

  test("a rule line that the user edited since the Apply stays in the file", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    writeFileSync(file, readFileSync(file, "utf8").replace("Keep sentences short.", "Keep sentences very short."));
    const outcome = undoAudit(store, "global");
    expect(outcome).toMatchObject({ status: "undone", undone: { instructions: { removed: 1, left: 1 } } });
    expect(readFileSync(file, "utf8")).toBe(`${RULES}\n- Keep sentences very short.\n`);
  });

  test("a file the Apply created goes away with its rules, and the CLI prints what it did", () => {
    const { store } = setup();
    const scope = "example.com/team/app";
    const root = tempRepo({ remote: `https://${scope}.git` });
    putNote(store, { id: "r1", scope, kind: "convention", body: "a repo rule" });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "repo note");
    proposeAudit(store, { items: [{ id: "r1", action: "promote", why: "x", rule: "- Name the module in each commit." }] }, { scope, root, head: null });
    applyAudit(store, scope, { picks: [{ id: "r1", action: "promote" }] });
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("- Name the module in each commit.\n");

    const result = kb(store, ["audit", "undo"], { cwd: root });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("1 note is as it was");
    expect(result.stdout).toContain("CLAUDE.md: took out 1 rule");
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
    expect(store.find("r1")!.promoted_to).toBeUndefined();
    expect(kb(store, ["audit", "undo"], { cwd: root }).stdout).toContain("nothing to undo");
  });
});
