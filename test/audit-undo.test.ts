import { describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyAudit, auditData, openAudits, proposeAudit, readAudit } from "../cli/audit.ts";
import { syncNow } from "../cli/sync.ts";
import { undoAudit, undoText } from "../cli/audit-undo.ts";
import { readLog } from "../cli/log.ts";
import { moveNotes, moveScope, tidyTrash, updateNote } from "../cli/write.ts";
import type { RepoInfo } from "../cli/scope.ts";
import type { Store } from "../cli/store.ts";
import { MAIN, daysAgo, kb, machineConfig, plain, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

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

  test("an Apply that changed no note keeps the receipt of the last Apply that did", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    putNote(store, { id: "x1", kind: "convention", body: "x1" });
    proposeAudit(store, { items: [{ id: "x1", action: "keep", why: "x" }] }, GLOBAL);
    applyAudit(store, "global", { picks: [{ id: "x1", action: "keep" }] });
    expect(readAudit(store, "global")!.result).toBeDefined();

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("a")!.body.trim()).toBe("body of a");
    expect(undoAudit(store, "global").status).toBe("nothing");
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

  test("a note that no file has the id of any more refuses the whole undo before any write", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    rmSync(join(store.home, "trash/global/b.md"));
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "clear the trash");
    const applied = snapshot(store, file);

    expect(() => undoAudit(store, "global")).toThrow(/b \(no file has that id\)[\s\S]*Nothing changed/);
    expect(snapshot(store, file)).toBe(applied);
    expect(readAudit(store, "global")!.applied!.undone).toBeUndefined();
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
    // The rule of the second promote sits right below the edited rule, so its neighbour is not the line that the Apply saw.
    expect(outcome).toMatchObject({ status: "undone", undone: { instructions: { removed: 0, left: 2 } } });
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences very short.");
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

const PAUSE = join(import.meta.dir, "pause-git.ts");
const BUSY = /another kb command holds the store's lock/;

/** Start `kb audit undo` in its own process. It stops at the git call that `pause` names, until `go` runs. */
async function pausedUndo(store: Store, pause: string, scope = "global") {
  const dir = tempDir();
  const mark = join(dir, "mark");
  const release = join(dir, "release");
  const child = Bun.spawn([process.execPath, "--preload", PAUSE, MAIN, "audit", "undo", scope], {
    cwd: plain(),
    env: { ...process.env, KB_HOME: store.home, KB_PAUSE: pause, KB_PAUSE_MARK: mark, KB_PAUSE_RELEASE: release },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const until = Date.now() + 20_000;
  while (!existsSync(mark)) {
    if (child.exitCode !== null || Date.now() > until) {
      child.kill();
      throw new Error(`the undo ended without a stop at ${pause}:\n${await new Response(child.stderr).text()}${await new Response(child.stdout).text()}`);
    }
    await Bun.sleep(20);
  }
  return { child, go: () => writeFileSync(release, "") };
}

const subjects = (store: Store, count: number) => sh(store.home, "git", "log", `-${count}`, "--format=%B").trim();

describe("kb audit undo with other work in the way", () => {
  test("a stopped undo holds the lock: a second undo, a new Apply and a sync wait for it and do not overwrite", async () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    putNote(store, { id: "x1", kind: "convention", body: "x1" });
    proposeAudit(store, { items: [{ id: "x1", action: "trash", why: "x" }] }, GLOBAL);
    const run = await pausedUndo(store, "before:rev-parse:--git-path");
    try {
      store.gitLockWaitMs = 300;
      expect(() => undoAudit(store, "global")).toThrow(BUSY);
      expect(() => applyAudit(store, "global", { picks: [{ id: "x1", action: "trash" }] })).toThrow(BUSY);
      // A sync takes this same lock around its rebase.
      expect(store.withGitLock(() => true)).toBeUndefined();
    } finally {
      run.go();
    }
    expect(await run.child.exited).toBe(0);
    expect(store.find("x1")!.trashed).toBeFalsy();
    expect(store.find("a")!.body.trim()).toBe("body of a");
    expect(readFileSync(file, "utf8")).toBe(RULES);
    expect(readAudit(store, "global")!.applied!.undone).toBeDefined();
  });

  test("a new proposal waits for a stopped undo, so the undo cannot write over it", async () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const run = await pausedUndo(store, "before:rev-parse:--git-path");
    try {
      store.gitLockWaitMs = 300;
      expect(() => proposeAudit(store, { items: [{ id: "e", action: "trash", why: "x" }] }, GLOBAL)).toThrow(BUSY);
    } finally {
      run.go();
    }
    expect(await run.child.exited).toBe(0);
  });

  test("a note that another command writes while the undo runs stops the undo, and the note keeps that text", async () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const path = join(store.home, "notes/global/a.md");
    const run = await pausedUndo(store, "after:status");
    const edited = `${readFileSync(path, "utf8")}\na line of another command\n`;
    writeFileSync(path, edited);
    run.go();
    expect(await run.child.exited).not.toBe(0);
    expect(await new Response(run.child.stderr).text()).toMatch(/a note changed while the command ran \(notes\/global\/a\.md\)[\s\S]*Nothing changed/);
    expect(readFileSync(path, "utf8")).toBe(edited);
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(readAudit(store, "global")!.applied!.undone).toBeUndefined();
  });

  test("an undo that stops after the file writes and before the commit is put right by the next one", async () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const id = readAudit(store, "global")!.applied!.id;
    const run = await pausedUndo(store, "before:commit");
    run.child.kill(9);
    await run.child.exited;
    run.go();
    expect(readFileSync(file, "utf8")).toBe(RULES);

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(subjects(store, 1)).toContain(`kb-undo: ${id}`);
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(store.find("b")!.trashed).toBeFalsy();
  });

  test("an undo that stops after the commit is not repeated, so a rule that the user adds again stays", async () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const run = await pausedUndo(store, "after:commit");
    run.child.kill(9);
    await run.child.exited;
    run.go();
    writeFileSync(file, `${RULES}\n\n- Keep sentences short.\n`);

    expect(undoAudit(store, "global").status).toBe("nothing");
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(readAudit(store, "global")!.applied!.undone).toBeDefined();
    expect(store.find("b")!.trashed).toBeFalsy();
  });

  test("an Apply that a hook refuses throws, puts every file back and leaves no result", () => {
    const { store, file, picks } = setup();
    const before = snapshot(store, file);
    const hook = join(store.home, ".git/hooks/pre-commit");
    mkdirSync(join(store.home, ".git/hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho refused by the hook >&2\nexit 1\n");
    chmodSync(hook, 0o755);

    expect(() => applyAudit(store, "global", { picks })).toThrow(/refused by the hook[\s\S]*Nothing changed/);
    expect(snapshot(store, file)).toBe(before);
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(readAudit(store, "global")!.result).toBeUndefined();
    expect(readAudit(store, "global")!.applied).toBeUndefined();
  });

  test("a staged and an unstaged change of .gitignore stay out of the undo commit and stay as they were", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const ignore = join(store.home, ".gitignore");
    writeFileSync(ignore, `${readFileSync(ignore, "utf8")}staged-entry\n`);
    sh(store.home, "git", "add", ".gitignore");
    writeFileSync(ignore, `${readFileSync(ignore, "utf8")}unstaged-entry\n`);

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(sh(store.home, "git", "show", "--name-only", "--format=", "HEAD")).not.toContain(".gitignore");
    expect(sh(store.home, "git", "diff", "--cached", "--name-only")).toBe(".gitignore");
    expect(sh(store.home, "git", "diff", "--name-only")).toBe(".gitignore");
    expect(sh(store.home, "git", "show", ":.gitignore")).toContain("staged-entry");
    expect(sh(store.home, "git", "show", ":.gitignore")).not.toContain("unstaged-entry");
  });

  test("a note with a staged change of the user stops the undo, and the staged version stays", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const path = join(store.home, "notes/global/a.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("Title of a", "Title of a, staged"));
    sh(store.home, "git", "add", "notes/global/a.md");
    const applied = snapshot(store, file);

    expect(() => undoAudit(store, "global")).toThrow(/notes\/global\/a\.md.*not committed/);
    expect(snapshot(store, file)).toBe(applied);
    expect(sh(store.home, "git", "show", ":notes/global/a.md")).toContain("staged");
  });

  test("a note that the user put back to its text before the Apply by hand, with no commit, stops the undo", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const path = join(store.home, "notes/global/a.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("the new body of a", "body of a"));
    const applied = snapshot(store, file);

    expect(() => undoAudit(store, "global")).toThrow(/notes\/global\/a\.md.*not committed/);
    expect(snapshot(store, file)).toBe(applied);
    expect(readAudit(store, "global")!.applied!.undone).toBeUndefined();
  });

  test("the CLI undo does not delete a note of the trash that expired, and makes one commit", () => {
    const { store, picks } = setup();
    putNote(store, { id: "old", kind: "convention", body: "old", trashed_at: daysAgo(40) }, true);
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "an old trashed note");
    applyAudit(store, "global", { picks });
    const count = Number(sh(store.home, "git", "rev-list", "--count", "HEAD"));

    const result = kb(store, ["audit", "undo", "global"]);
    expect(result.code).toBe(0);
    expect(existsSync(join(store.home, "trash/global/old.md"))).toBe(true);
    expect(Number(sh(store.home, "git", "rev-list", "--count", "HEAD"))).toBe(count + 1);
  });

  test("a note that the user renamed after the Apply is found by its id", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    sh(store.home, "git", "mv", "notes/global/a.md", "notes/global/renamed-a.md");
    sh(store.home, "git", "commit", "-q", "-m", "rename");

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("a")!.body.trim()).toBe("body of a");
    expect(store.find("a")!.path).toContain("renamed-a.md");
  });

  test("a note that the user renamed before the Apply gets no second file, and the undo puts it back", () => {
    const { store, picks } = setup();
    sh(store.home, "git", "mv", "notes/global/a.md", "notes/global/renamed-a.md");
    sh(store.home, "git", "commit", "-q", "-m", "rename");
    applyAudit(store, "global", { picks });
    expect(existsSync(join(store.home, "notes/global/a.md"))).toBe(false);
    expect(readFileSync(join(store.home, "notes/global/renamed-a.md"), "utf8")).toContain("the new body of a");

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(readFileSync(join(store.home, "notes/global/renamed-a.md"), "utf8")).toContain("body of a");
    expect(existsSync(join(store.home, "notes/global/a.md"))).toBe(false);
  });

  test("a note that the Apply trashed and a scope move took to a new scope comes back there, and its rule goes", () => {
    const { store } = setup();
    const scope = "example.com/team/app";
    const moved = "example.com/team/next";
    const root = tempRepo({ remote: `https://${scope}.git` });
    putNote(store, { id: "r1", scope, kind: "convention", body: "r1" });
    putNote(store, { id: "r2", scope, kind: "convention", body: "r2" });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "repo notes");
    const repo = { scope, root, head: null };
    proposeAudit(store, { items: [{ id: "r1", action: "trash", why: "x" }, { id: "r2", action: "promote", why: "x", rule: "- Name the module in each commit." }] }, repo);
    applyAudit(store, scope, { picks: [{ id: "r1", action: "trash" }, { id: "r2", action: "promote" }] });
    moveScope(store, scope, moved);

    expect(undoAudit(store, scope).status).toBe("undone");
    expect(store.find("r1")!.trashed).toBeFalsy();
    expect(store.find("r1")!.scope).toBe(moved);
    expect(existsSync(join(store.home, "trash", moved, "r1.md"))).toBe(false);
    expect(store.find("r2")!.promoted_to).toBeUndefined();
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
  });

  test("a note that two files have the id of stops the whole undo and names both files", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const text = readFileSync(join(store.home, "notes/global/a.md"), "utf8");
    writeFileSync(join(store.home, "notes/global/copy-of-a.md"), text);
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "a copy");
    const applied = snapshot(store, file);

    const message = (() => {
      try {
        undoAudit(store, "global");
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    })();
    for (const name of ["notes/global/a.md", "notes/global/copy-of-a.md", "Nothing changed"]) expect(message).toContain(name);
    expect(snapshot(store, file)).toBe(applied);
  });

  test("a comment that the user put next to the check date stops the undo, so the retry cannot drop it", () => {
    const { store, file, picks } = setup();
    // The Apply of this note changes only its check date, and the user edits that same line.
    const path = join(store.home, "notes/global/e.md");
    applyAudit(store, "global", { picks });
    const text = readFileSync(path, "utf8");
    expect(text).toContain("last_verified");
    writeFileSync(path, text.replace(/(last_verified: .*)\n/, "$1 # checked by hand\n"));
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "a comment");
    const applied = snapshot(store, file);

    expect(() => undoAudit(store, "global")).toThrow(/e[\s\S]*Nothing changed/);
    expect(snapshot(store, file)).toBe(applied);
    expect(readFileSync(path, "utf8")).toContain("# checked by hand");
  });

  test("the receipt of an undo keeps no text, and a receipt older than the trash is dropped", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    expect(undoAudit(store, "global").status).toBe("undone");
    expect(readAudit(store, "global")!.applied!.notes).toEqual([]);

    const old = readAudit(store, "global")!;
    old.applied = { ...old.applied!, at: daysAgo(31) };
    writeFileSync(store.statePath("audits.json"), JSON.stringify({ global: old }));
    expect(readAudit(store, "global")!.applied).toBeUndefined();
  });
});

/** A kb command in its own process, with no pause. It waits on the store's lock as any other command does. */
function spawnKb(store: Store, args: string[], stdin?: string) {
  return Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: plain(),
    env: { ...process.env, KB_HOME: store.home },
    stdout: "pipe",
    stderr: "pipe",
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
  });
}

describe("every writer takes the lock and settles a stopped transaction first", () => {
  test("a sync after an undo that stopped before its commit does not commit the undo's files, and the undo can run again", async () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const run = await pausedUndo(store, "before:commit");
    run.child.kill(9);
    await run.child.exited;
    run.go();

    expect(syncNow(store).status).toBe("no-remote");
    expect(sh(store.home, "git", "log", "--format=%s")).not.toContain("kb: sync");
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(readFileSync(file, "utf8")).toBe(RULES);
    expect(subjects(store, 1)).toContain("kb-undo:");
  });

  test("a restored note that the user edited since a stopped undo keeps the journal, and no writer writes", async () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const run = await pausedUndo(store, "before:commit");
    run.child.kill(9);
    await run.child.exited;
    run.go();
    // The stopped undo wrote the restored note b and removed its trash copy. The user edits the restored note.
    const restored = join(store.home, "notes/global/b.md");
    const edited = `${readFileSync(restored, "utf8")}\na line that the user wrote\n`;
    writeFileSync(restored, edited);

    const journal = join(store.home, ".state/audit-journal.json");
    expect(() => undoAudit(store, "global")).toThrow(/notes\/global\/b\.md changed after it[\s\S]*keeps the journal/);
    expect(() => moveNotes(store, ["c"], true)).toThrow(/notes\/global\/b\.md changed after it/);
    expect(syncNow(store).status).toBe("error");
    expect(existsSync(journal)).toBe(true);
    expect(readFileSync(restored, "utf8")).toBe(edited);
    expect(existsSync(join(store.home, "trash/global/b.md"))).toBe(false);
    expect(store.find("c")!.trashed).toBeFalsy();
  });

  test("an Apply stops while a conflicted merge waits, and leaves the merge, the index and HEAD as they were", () => {
    const { store, file, picks } = setup();
    putNote(store, { id: "m", kind: "convention", body: "base" });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "m");
    const note = join(store.home, "notes/global/m.md");
    const trunk = sh(store.home, "git", "branch", "--show-current").trim();
    sh(store.home, "git", "checkout", "-q", "-b", "side");
    writeFileSync(note, readFileSync(note, "utf8").replace("base", "side"));
    sh(store.home, "git", "commit", "-q", "-am", "side");
    sh(store.home, "git", "checkout", "-q", trunk);
    writeFileSync(note, readFileSync(note, "utf8").replace("base", "main"));
    sh(store.home, "git", "commit", "-q", "-am", "main");
    expect(Bun.spawnSync(["git", "merge", "side"], { cwd: store.home, stdout: "pipe", stderr: "pipe" }).exitCode).not.toBe(0);
    const head = sh(store.home, "git", "rev-parse", "HEAD");
    const status = sh(store.home, "git", "status", "--porcelain");
    const before = snapshot(store, file);

    expect(() => applyAudit(store, "global", { picks })).toThrow(/operation in progress[\s\S]*MERGE_HEAD/);
    expect(existsSync(join(store.home, ".git/MERGE_HEAD"))).toBe(true);
    expect(sh(store.home, "git", "rev-parse", "HEAD")).toBe(head);
    expect(sh(store.home, "git", "status", "--porcelain")).toBe(status);
    expect(status).toContain("UU notes/global/m.md");
    expect(snapshot(store, file)).toBe(before);
    expect(existsSync(join(store.home, ".state/audit-journal.json"))).toBe(false);
  });

  test("an index that git cannot reset after the commit keeps the journal and the receipt, and the next command finishes it", async () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const run = await pausedUndo(store, "after:commit");
    // Another process holds the index just after the commit.
    const lock = join(store.home, ".git/index.lock");
    writeFileSync(lock, "");
    run.go();
    expect(await run.child.exited).not.toBe(0);
    expect(await new Response(run.child.stderr).text()).toMatch(/the commit is made, but git could not set the index/);
    expect(existsSync(join(store.home, ".state/audit-journal.json"))).toBe(true);
    expect(readAudit(store, "global")!.applied!.undone).toBeUndefined();
    // While the lock stays, no writer goes on.
    expect(() => moveNotes(store, ["c"], true)).toThrow(/could not set the index/);

    rmSync(lock);
    expect(undoAudit(store, "global")).toMatchObject({ status: "nothing", reason: expect.stringContaining("taken back") });
    expect(readAudit(store, "global")!.applied!.undone).toBeDefined();
    expect(existsSync(join(store.home, ".state/audit-journal.json"))).toBe(false);
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(readFileSync(file, "utf8")).toBe(RULES);
  });

  test("a proposal and a kb add that wait for an undo read the notes after it", async () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const run = await pausedUndo(store, "before:rev-parse:--git-path");
    const proposal = spawnKb(store, ["audit", "propose"], JSON.stringify({ items: [{ id: "a", action: "rewrite", why: "x", body: "a proposal after the undo" }] }));
    const add = spawnKb(store, ["add", "--json"], JSON.stringify({ id: "e", body: "a late edit" }));
    await Bun.sleep(600);
    expect(proposal.exitCode).toBeNull();
    expect(add.exitCode).toBeNull();
    expect(store.find("e")!.body.trim()).toBe("body of e");
    run.go();
    expect(await run.child.exited).toBe(0);
    expect(await proposal.exited).toBe(0);
    expect(await add.exited).toBe(0);

    // The hashes of the proposal are of the notes as the undo left them, so the card is live. The late edit is its own commit after the undo.
    expect(openAudits(store)).toEqual(["global"]);
    expect(store.find("e")!.body.trim()).toBe("a late edit");
    expect(sh(store.home, "git", "log", "--format=%s%n%b", "-3")).toMatch(/kb: update e[\s\S]*kb: undo the apply/);
    expect(sh(store.home, "git", "show", "HEAD~1:notes/global/e.md")).not.toContain("a late edit");
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
  });
});

describe("receipts", () => {
  test("a checked keep that changes no byte keeps the receipt of the last Apply that changed notes", () => {
    const { store, picks } = setup();
    setSystemTime(new Date("2030-01-01T00:00:00Z"));
    try {
      applyAudit(store, "global", { picks });
      const receipt = readAudit(store, "global")!.applied!.id;
      const commits = sh(store.home, "git", "rev-list", "--count", "HEAD");
      // The note e was checked in this second already, so a second check writes the same bytes.
      proposeAudit(store, { items: [{ id: "e", action: "keep", why: "x", checked: true }] }, GLOBAL);
      applyAudit(store, "global", { picks: [{ id: "e", action: "keep" }] });
      expect(readAudit(store, "global")!.applied!.id).toBe(receipt);
      expect(sh(store.home, "git", "rev-list", "--count", "HEAD")).toBe(commits);
      expect(undoAudit(store, "global").status).toBe("undone");
    } finally {
      setSystemTime();
    }
  });

  test("a receipt older than the trash keeps notes is deleted from the audits file", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const path = store.statePath("audits.json");
    const all = JSON.parse(readFileSync(path, "utf8"));
    all.global.applied.at = daysAgo(40);
    writeFileSync(path, JSON.stringify(all));
    expect(readAudit(store, "global")!.applied).toBeUndefined();
    expect(JSON.parse(readFileSync(path, "utf8")).global.applied).toBeDefined();

    tidyTrash(store);
    expect(JSON.parse(readFileSync(path, "utf8")).global.applied).toBeUndefined();
  });
});
