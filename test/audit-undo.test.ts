import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AppliedNote, type NoteFile, applyAudit, bytesOf, auditData, lastReceipt, proposeAudit, readAll, readAudit, refuseGitBusy, writeAll } from "../cli/audit.ts";
import { undoAudit } from "../cli/audit-undo.ts";
import { checkoutsOnDisk, rememberRepo } from "../cli/repos.ts";
import { tidyTrash } from "../cli/write.ts";
import type { RepoInfo } from "../cli/scope.ts";
import { Store } from "../cli/store.ts";
import { MAIN, ROOT, daysAgo, kb, machineConfig, plain, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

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
  return hash.update(existsSync(file) ? readFileSync(file) : "<none>").digest("hex");
}

/** Each note file of the store with this id, in notes/ and in the trash, as paths relative to the store. */
function filesOf(store: Store, id: string): string[] {
  return [...store.notes(), ...store.notes({ trashed: true })].filter((note) => note.id === id).map((note) => note.path.slice(store.home.length + 1));
}

describe("kb audit undo", () => {
  test("puts the notes, the trash and the instruction file back byte for byte, and a second undo has nothing to take back", () => {
    const { store, file, picks } = setup();
    const before = snapshot(store, file);
    const result = applyAudit(store, "global", { picks });
    expect(result.undoable).toBe(true);
    expect(snapshot(store, file)).not.toBe(before);
    expect(lastReceipt(readAudit(store, "global"))!.pending).toBeUndefined();

    const outcome = undoAudit(store, "global");
    expect(outcome).toMatchObject({ status: "undone", undone: { kept: [], instructions: { removed: 2, gone: 0, kept: 0 } } });
    expect(snapshot(store, file)).toBe(before);
    expect(sh(store.home, "git", "log", "-1", "--format=%s")).toBe("kb: undo the apply of the audit of global");
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(auditData(store, "global").result).toMatchObject({ undoable: false, undone: { notes: expect.arrayContaining(["a", "b", "c", "d", "e"]) } });
    // The used receipt keeps no note text.
    expect(lastReceipt(readAudit(store, "global"))!.notes).toEqual([]);

    expect(undoAudit(store, "global")).toMatchObject({ status: "nothing", reason: expect.stringContaining("taken back") });
    expect(sh(store.home, "git", "rev-list", "--count", "HEAD")).toBe("3");
  });

  test("the checkouts of a repo are found from git's files, and a worktree entry with no gitdir file costs only itself", () => {
    const main = tempRepo();
    const one = join(tempDir(), "one");
    const two = join(tempDir(), "two");
    sh(main, "git", "worktree", "add", "-q", "--detach", one);
    sh(main, "git", "worktree", "add", "-q", "--detach", two);
    mkdirSync(join(main, ".git", "worktrees", "broken"));
    const real = (path: string) => fs.realpathSync(path);
    const found = (root: string) => checkoutsOnDisk(root).map(real).sort();
    const all = [main, one, two].map(real).sort();
    expect(found(main)).toEqual(all);
    expect(found(one)).toEqual(all);
  });

  test("a lookup from a linked worktree finds the main checkout when its path holds a newline", () => {
    const main = tempRepo({ name: "ma\nin" });
    const worktree = join(tempDir(), "worktree");
    sh(main, "git", "worktree", "add", "-q", "--detach", worktree);
    expect(checkoutsOnDisk(worktree).map((path) => fs.realpathSync(path)).sort()).toEqual([main, worktree].map((path) => fs.realpathSync(path)).sort());
  });

  test("kb status names each note that a git revert of an undo left promoted with no rule, and its command loads the note again", () => {
    const { store, file, picks } = setup();
    const missing = () => (kb(store, ["status", "--json"]).json.items as { kind: string; what: string; command: string }[]).filter((item) => item.kind === "rule-missing");
    applyAudit(store, "global", { picks });
    expect(missing()).toEqual([]);

    undoAudit(store, "global");
    sh(store.home, "git", "revert", "--no-edit", "HEAD");
    // The notes are promoted again, and the instruction file is outside the store, so it has no rule.
    expect(readFileSync(file, "utf8")).toBe(RULES);
    expect(missing().map((item) => item.what)).toEqual([expect.stringContaining("The note c "), expect.stringContaining("The note d ")]);

    // The rule may be on another branch or in another clone: the user pulls first, or the note and the rule come twice.
    expect(missing()[0]!.command).toStartWith("If the rule may be on another branch or in another clone, pull or merge first.");
    const [, json] = /echo '(.+)' \| kb add/.exec(missing()[0]!.command)!;
    expect(kb(store, ["add"], { stdin: json }).code).toBe(0);
    const c = store.notes().find((note) => note.id === "c")!;
    expect([c.promoted_to, c.promoted_rule]).toEqual([undefined, undefined]);
    // The other way out: the lines of the rule go back into the file.
    writeFileSync(file, `${RULES}\n- Prefer plain words.\n`);
    expect(missing()).toEqual([]);
  });

  test("kb status raises no alarm for a repo rule that is in another worktree of the repo, and not committed yet", () => {
    const { store } = setup();
    const main = tempRepo({ remote: "https://example.com/team/app.git" });
    const worktree = join(tempDir(), "worktree");
    sh(main, "git", "worktree", "add", "-q", worktree);
    const scope = "example.com/team/app";
    putNote(store, { id: "r", scope, kind: "convention", body: "body of r" });
    proposeAudit(store, { items: [{ id: "r", action: "promote", why: "x", rule: "- Keep sentences short." }] }, { scope, root: worktree, head: "abc1234" });
    applyAudit(store, scope, { picks: [{ id: "r", action: "promote" }] });
    const missing = (cwd: string) => (kb(store, ["status", "--json"], { cwd }).json.items as { kind: string }[]).filter((item) => item.kind === "rule-missing").length;
    expect([missing(main), missing(worktree)]).toEqual([0, 0]);
    rmSync(join(worktree, "CLAUDE.md"));
    expect([missing(main), missing(worktree)]).toEqual([1, 1]);
  });

  test("an Apply that changes no byte keeps the receipt of the last Apply that did", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const receipt = lastReceipt(readAudit(store, "global"))!.id;
    putNote(store, { id: "x1", kind: "convention", body: "x1" });
    proposeAudit(store, { items: [{ id: "x1", action: "keep", why: "x" }] }, GLOBAL);
    applyAudit(store, "global", { picks: [{ id: "x1", action: "keep" }] });
    expect(lastReceipt(readAudit(store, "global"))!.id).toBe(receipt);

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("a")!.body.trim()).toBe("body of a");
  });

  test("a sync that squashes the Apply commit and a new proposal do not stop the undo", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    putNote(store, { id: "later", kind: "convention", body: "added after the Apply" });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "later");
    sh(store.home, "git", "reset", "-q", "--soft", "HEAD~2");
    sh(store.home, "git", "commit", "-q", "-m", "kb: sync");
    putNote(store, { id: "x1", kind: "convention", body: "x1" });
    proposeAudit(store, { items: [{ id: "x1", action: "keep", why: "x" }] }, GLOBAL);

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(store.find("later")).toBeDefined();
    expect(store.find("b")!.trashed).toBeFalsy();
    expect(store.find("a")!.body.trim()).toBe("body of a");
    expect(readFileSync(file, "utf8")).toBe(RULES);
  });

  test("a note edited after the Apply is kept and named, and the other notes go back", () => {
    const { store, file, picks } = setup();
    const before = readFileSync(join(store.home, "notes/global/c.md"), "utf8");
    applyAudit(store, "global", { picks });
    const a = join(store.home, "notes/global/a.md");
    writeFileSync(a, readFileSync(a, "utf8").replace("the new body of a", "the new body of a, edited by hand"));

    const result = kb(store, ["audit", "undo"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("4 notes are as they were");
    expect(result.stdout).toContain("a: changed since the Apply");
    expect(readFileSync(a, "utf8")).toContain("edited by hand");
    expect(readFileSync(join(store.home, "notes/global/c.md"), "utf8")).toBe(before);
    expect(store.find("b")!.trashed).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe(RULES);
    // The receipt is used: the kept note is the user's to fix.
    expect(kb(store, ["audit", "undo"]).stdout).toContain("nothing to undo");
  });

  test("a note that the user renamed after the Apply is found by its id and put back where it is", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    sh(store.home, "git", "mv", "notes/global/a.md", "notes/global/renamed-a.md");
    sh(store.home, "git", "commit", "-q", "-m", "rename");

    expect(undoAudit(store, "global").status).toBe("undone");
    expect(filesOf(store, "a")).toEqual(["notes/global/renamed-a.md"]);
    expect(store.find("a")!.body.trim()).toBe("body of a");
  });

  test("a rule line that the user edited since the Apply stays in the file", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    writeFileSync(file, readFileSync(file, "utf8").replace("Keep sentences short.", "Keep sentences very short."));
    // The rule of the second promote sits right below the edited rule, so its neighbour is not the line that the Apply saw.
    expect(undoAudit(store, "global")).toMatchObject({ status: "undone", undone: { instructions: { removed: 0, gone: 1, kept: 1 } } });
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences very short.");
    expect(readFileSync(file, "utf8")).toContain("- Prefer plain words.");
  });

  test("a file the Apply created goes away with its rules", () => {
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
    expect(result.stdout).toContain("CLAUDE.md: took out 1 rule");
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
    expect(store.find("r1")!.promoted_to).toBeUndefined();
  });

  test("an Apply, an Apply that changes no byte and an undo stop while a merge waits, before any write", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    putNote(store, { id: "m", kind: "convention", body: "base" });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "m");
    const note = join(store.home, "notes/global/m.md");
    const branch = sh(store.home, "git", "branch", "--show-current");
    sh(store.home, "git", "checkout", "-q", "-b", "side");
    writeFileSync(note, readFileSync(note, "utf8").replace("base", "side"));
    sh(store.home, "git", "commit", "-q", "-am", "side");
    sh(store.home, "git", "checkout", "-q", branch);
    writeFileSync(note, readFileSync(note, "utf8").replace("base", "main"));
    sh(store.home, "git", "commit", "-q", "-am", "main");
    expect(Bun.spawnSync(["git", "merge", "side"], { cwd: store.home, stdout: "pipe", stderr: "pipe" }).exitCode).not.toBe(0);
    const head = sh(store.home, "git", "rev-parse", "HEAD");
    const files = snapshot(store, file);

    expect(() => undoAudit(store, "global")).toThrow(/operation in progress[\s\S]*MERGE_HEAD/);
    putNote(store, { id: "x1", kind: "convention", body: "x1" });
    proposeAudit(store, { items: [{ id: "x1", action: "keep", why: "x" }] }, GLOBAL);
    const zero = snapshot(store, file);
    expect(() => applyAudit(store, "global", { picks: [{ id: "x1", action: "keep" }] })).toThrow(/operation in progress/);
    expect(snapshot(store, file)).toBe(zero);
    expect(files).not.toBe(zero);
    expect(sh(store.home, "git", "rev-parse", "HEAD")).toBe(head);
    expect(readAudit(store, "global")!.result).toBeUndefined();
    expect(lastReceipt(readAudit(store, "global"))!.undone).toBeUndefined();
  });

  test("a receipt older than the trash keeps notes is deleted from the audits file", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const path = store.statePath("audits.json");
    const all = JSON.parse(readFileSync(path, "utf8"));
    all.global.receipts[0].at = daysAgo(40);
    writeFileSync(path, JSON.stringify(all));
    expect(lastReceipt(readAudit(store, "global"))).toBeUndefined();

    tidyTrash(store);
    expect(JSON.parse(readFileSync(path, "utf8")).global.receipts).toBeUndefined();
  });

  test.each([
    ["a null note", (r: any) => (r.notes = [null])],
    ["a note with no file before it", (r: any) => delete r.notes[0].before],
    ["splices that are no list", (r: any) => (r.instructions = { name: "CLAUDE.md", path: "/x", splices: null })],
    ["note bytes that are not base64", (r: any) => (r.notes[0].before.bytes = "!!!")],
    ["note bytes that are empty", (r: any) => (r.notes[0].before.bytes = "")],
  ])("a pending receipt with %s reads as no receipt, so the trash and an undo go on", (_, damage) => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const path = store.statePath("audits.json");
    const all = JSON.parse(readFileSync(path, "utf8"));
    all.global.receipts[0].pending = true;
    damage(all.global.receipts[0]);
    writeFileSync(path, JSON.stringify(all));
    expect(lastReceipt(readAudit(store, "global"))).toBeUndefined();
    expect(() => tidyTrash(store)).not.toThrow();
    expect(undoAudit(store, "global").status).toBe("nothing");
  });

  test("an Apply stops while the last Apply is pending, before any write, and the undo still works", () => {
    const { store, file, picks } = setup();
    const before = snapshot(store, file);
    applyAudit(store, "global", { picks });
    const path = store.statePath("audits.json");
    const all = JSON.parse(readFileSync(path, "utf8"));
    all.global.receipts[0].pending = true;
    writeFileSync(path, JSON.stringify(all));
    proposeAudit(store, { items: [{ id: "e", action: "rewrite", why: "x", body: "the new body of e" }] }, GLOBAL);
    const applied = snapshot(store, file);

    expect(() => applyAudit(store, "global", { picks: [{ id: "e", action: "rewrite" }] })).toThrow(/stopped half way\. Run kb audit undo \w+ first/);
    expect(snapshot(store, file)).toBe(applied);
    expect(undoAudit(store, "global").status).toBe("undone");
    expect(snapshot(store, file)).toBe(before);
  });
});

/** A store with a local bare remote and `count` notes, and a proposal that rewrites half of them and trashes the other half. */
function bigStore(count: number) {
  const base = tempDir();
  const remote = join(base, "remote.git");
  sh(base, "git", "init", "-q", "--bare", "-b", "main", remote);
  const store = new Store(join(base, "store"));
  sh(base, "git", "clone", "-q", remote, store.home);
  store.ensure();
  machineConfig(store, { sync: true });
  const ids = Array.from({ length: count }, (_, i) => `n${String(i).padStart(3, "0")}`);
  for (const id of ids) putNote(store, { id, kind: "convention", body: `body of ${id}` });
  sh(store.home, "git", "add", "-A");
  sh(store.home, "git", "commit", "-q", "-m", "init");
  sh(store.home, "git", "push", "-q", "origin", "main");
  const items = ids.map((id, i) => (i % 2 === 0 ? { id, action: "rewrite", why: "x", body: `new body of ${id}` } : { id, action: "trash", why: "x" }));
  proposeAudit(store, { items }, GLOBAL);
  return { store, picks: items.map(({ id, action }) => ({ id, action })) };
}

/** Start `args` in a child process and SIGKILL it as soon as `ready` is true. */
async function killWhen(args: string[], store: Store, ready: () => boolean): Promise<void> {
  const child = Bun.spawn([process.execPath, ...args], { cwd: plain(), env: { ...process.env, KB_HOME: store.home }, stdout: "ignore", stderr: "pipe", stdin: "ignore" });
  const until = Date.now() + 20_000;
  while (!ready()) {
    if (child.exitCode !== null || Date.now() > until) throw new Error(`the child ended before the kill:\n${await new Response(child.stderr).text()}`);
  }
  child.kill("SIGKILL");
  await child.exited;
}

/** The text of a note file in a receipt. */
const textOf = (state: NoteFile) => bytesOf(state).toString("utf8");

/** Each note of the receipt has one file, at its place and with its text before the Apply. */
function expectAllBefore(store: Store, notes: AppliedNote[]): void {
  const wrong = notes.filter(({ id, before }) => {
    const files = filesOf(store, id);
    return files.length !== 1 || files[0] !== before.path || readFileSync(join(store.home, before.path), "utf8") !== textOf(before);
  });
  expect(wrong.map((note) => `${note.id}: ${filesOf(store, note.id).join(", ")}`)).toEqual([]);
}

const atAfter = (store: Store, notes: AppliedNote[]) => notes.filter(({ after }) => existsSync(join(store.home, after.path)) && readFileSync(join(store.home, after.path), "utf8") === textOf(after)).length;

describe("a stopped Apply or undo converges", () => {
  test("an undo killed half way, then a sync, then a second undo: every note is back, none lost or doubled", async () => {
    process.env.KB_NO_SYNC = "1";
    try {
      const { store, picks } = bigStore(300);
      applyAudit(store, "global", { picks });
      const notes = lastReceipt(readAudit(store, "global"))!.notes;
      expect(notes.length).toBe(300);

      const first = notes[0]!;
      const path = join(store.home, first.before.path);
      await killWhen([MAIN, "audit", "undo"], store, () => existsSync(path) && readFileSync(path, "utf8") === textOf(first.before));
      // The kill came half way: some notes are back, others are still as the Apply left them.
      const left = atAfter(store, notes);
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThan(300);

      const synced = kb(store, ["sync"]);
      expect(synced.code).toBe(0);
      const again = kb(store, ["audit", "undo", "--json"]);
      expect(again.code).toBe(0);
      expect(again.json).toMatchObject({ status: "undone", undone: { kept: [] } });
      expectAllBefore(store, notes);
      expect(kb(store, ["audit", "undo"]).stdout).toContain("nothing to undo");
    } finally {
      delete process.env.KB_NO_SYNC;
    }
  }, 60_000);

  test("an Apply killed half way leaves a pending receipt, and the undo puts every note back", async () => {
    process.env.KB_NO_SYNC = "1";
    try {
      const { store, picks } = bigStore(300);
      const script = join(tempDir(), "apply.ts");
      writeFileSync(script, `import { applyAudit } from ${JSON.stringify(join(ROOT, "cli/audit.ts"))};\nimport { Store } from ${JSON.stringify(join(ROOT, "cli/store.ts"))};\napplyAudit(new Store(), "global", { picks: ${JSON.stringify(picks)} });\n`);
      const path = join(store.home, "notes/global/n000.md");
      await killWhen([script], store, () => readFileSync(path, "utf8").includes("new body of n000"));
      const receipt = lastReceipt(readAudit(store, "global"))!;
      expect(receipt.pending).toBe(true);
      expect(atAfter(store, receipt.notes)).toBeLessThan(300);

      expect(kb(store, ["audit", "undo", "--json"]).json).toMatchObject({ status: "undone", undone: { kept: [] } });
      expectAllBefore(store, receipt.notes);
    } finally {
      delete process.env.KB_NO_SYNC;
    }
  }, 60_000);

  test("two undos at once: the second waits for the lock, then has nothing left to undo", async () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    // Hold the lock as a live kb process would, so both undos start and wait.
    const lock = store.statePath("git-lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), `${process.pid} test`);
    const start = () => Bun.spawn([process.execPath, MAIN, "audit", "undo"], { cwd: plain(), env: { ...process.env, KB_HOME: store.home }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const children = [start(), start()];
    await Bun.sleep(500);
    expect(children.every((child) => child.exitCode === null)).toBe(true);
    rmSync(lock, { recursive: true, force: true });
    const out = await Promise.all(children.map(async (child) => (await child.exited, await new Response(child.stdout).text())));
    expect(out.filter((text) => text.includes("5 notes are as they were"))).toHaveLength(1);
    expect(out.filter((text) => text.includes("nothing to undo"))).toHaveLength(1);
    expect(store.find("a")!.body.trim()).toBe("body of a");
  }, 30_000);
});

/** The real node:fs, so a test that swaps some of its functions can put them back. */
const realFs = { ...fs };

/** Run `fn` while node:fs has these functions in place of its own, in every module that imports them. */
function withFs<T>(swap: Partial<typeof fs>, fn: () => T): T {
  mock.module("node:fs", () => ({ ...realFs, ...swap }));
  try {
    return fn();
  } finally {
    mock.module("node:fs", () => realFs);
  }
}

/** True when the function that called the caller of this is in that file. */
const calledFrom = (file: string) => (new Error().stack?.split("\n")[3] ?? "").includes(file);

describe("kb audit undo leaves what it cannot prove", () => {
  test("a note written between the undo's read and its write is not deleted", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const a = lastReceipt(readAudit(store, "global"))!.notes.find((note) => note.id === "a")!;
    const path = join(store.home, a.before.path);
    // A killed undo put a back already. Then, while the next undo reads it, a writer puts the Apply's text there again.
    writeFileSync(path, textOf(a.before));
    let raced = false;
    const read = ((file: fs.PathOrFileDescriptor, options?: unknown) => {
      const text = realFs.readFileSync(file, options as BufferEncoding);
      if (!raced && file === path && calledFrom("audit-undo.ts")) {
        raced = true;
        realFs.writeFileSync(path, textOf(a.after));
      }
      return text;
    }) as typeof fs.readFileSync;

    withFs({ readFileSync: read }, () => undoAudit(store, "global"));
    expect(raced).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(textOf(a.after));
  });

  test("a trash that stopped half way and an edit of both copies: both stay and are named", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const b = lastReceipt(readAudit(store, "global"))!.notes.find((note) => note.id === "b")!;
    const active = join(store.home, b.before.path);
    const trash = join(store.home, b.after.path);
    const edited = textOf(b.before).replace("body of b", "body of b, edited on another clone");
    // Both copies differ from the receipt: the undo cannot say which is the note.
    writeFileSync(active, edited);
    writeFileSync(trash, textOf(b.after).replace("body of b", "body of b, edited too"));

    const first = undoAudit(store, "global");
    expect(filesOf(store, "b").sort()).toEqual([b.before.path, b.after.path].sort());
    expect(lastReceipt(readAudit(store, "global"))!.undone).toBeUndefined();
    expect(first).toMatchObject({ status: "undone", undone: { kept: [{ id: "b", open: true, why: expect.stringContaining("2 files have this id") }], left: expect.stringContaining("b") } });
  });

  test("a crash in the middle of the instruction file write leaves the file whole, with its mode and its link", () => {
    const { store, file, picks } = setup();
    // The configured path is a link: the link stays, and the file it points to gets the bytes.
    const link = join(tempDir(), "CLAUDE.md");
    symlinkSync(file, link);
    machineConfig(store, { globalInstructions: link });
    chmodSync(file, 0o640);
    applyAudit(store, "global", { picks });
    const applied = readFileSync(file, "utf8");
    const crash = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof path === "string" && dirname(path) === dirname(file)) {
        realFs.writeFileSync(path, "");
        throw new Error("no space left on device");
      }
      return (realFs.writeFileSync as (...args: unknown[]) => void)(path, ...rest);
    }) as typeof fs.writeFileSync;

    try {
      withFs({ writeFileSync: crash }, () => undoAudit(store, "global"));
    } catch {
      // The old undo threw here. Either way the file must be whole.
    }
    expect(readFileSync(file, "utf8")).toBe(applied);

    undoAudit(store, "global");
    expect(readFileSync(file, "utf8")).toBe(RULES);
    expect(statSync(file).mode & 0o777).toBe(0o640);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(dirname(file))).toEqual(["CLAUDE.md"]);
  });

  test("a pending Apply that did not mark its rules as written leaves them to the user", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const applied = readFileSync(file, "utf8");
    // The Apply stopped between its write of the file and the mark: kb cannot tell its rules from the user's.
    const all = readAll(store);
    all.global!.receipts![0] = { ...all.global!.receipts![0]!, pending: true, instructions: { ...all.global!.receipts![0]!.instructions!, written: undefined } };
    writeAll(store, all);

    const outcome = undoAudit(store, "global");
    expect(readFileSync(file, "utf8")).toBe(applied);
    expect(outcome).toMatchObject({ status: "undone", undone: { instructions: { removed: 0, unmarked: 2 } } });
    expect(store.find("a")!.body.trim()).toBe("body of a");
  });

  test("a promoted note edited since the Apply keeps its rule, so a session still gets the guidance", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const c = join(store.home, "notes/global/c.md");
    writeFileSync(c, readFileSync(c, "utf8").replace("body of c", "body of c, edited after the promote"));

    const outcome = undoAudit(store, "global");
    expect(store.find("c")!.promoted_to).toBeDefined();
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(outcome).toMatchObject({ status: "undone", undone: { kept: [{ id: "c" }], instructions: { removed: 1, held: [{ rule: "- Keep sentences short.", notes: ["c"] }] } } });
    expect(readFileSync(file, "utf8")).not.toContain("- Prefer plain words.");
  });

  test("a rule that an edited note holds stays, and the rule of the Apply right above it goes", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const d = join(store.home, "notes/global/d.md");
    writeFileSync(d, readFileSync(d, "utf8").replace("body of d", "body of d, edited after the promote"));

    const outcome = undoAudit(store, "global");
    expect(outcome).toMatchObject({ status: "undone", undone: { instructions: { removed: 1, kept: 0, held: [{ notes: ["d"] }] } } });
    expect(store.find("c")!.promoted_to).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(`${RULES}\n\n## Writing\n\n- Prefer plain words.\n`);
  });

  test("a rule held by a note with two files waits in the receipt with the rule next to it, and both go once the note is settled", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    // The rule of d comes right after the rule of c, so the rule of c cannot go while the rule of d stays.
    const d = join(store.home, "notes/global/d.md");
    const copy = join(store.home, "notes/global/d-copy.md");
    writeFileSync(copy, readFileSync(d, "utf8"));

    const first = undoAudit(store, "global");
    // The rule of c is not moved: it waits for d, so the undo does not tell the user to check the file.
    expect(first).toMatchObject({ status: "undone", undone: { kept: [{ id: "d", open: true }], instructions: { removed: 0, kept: 0, waiting: 1, held: [{ notes: ["d"] }] } } });
    expect(store.find("c")!.promoted_to).toBeUndefined();

    rmSync(copy);
    undoAudit(store, "global");
    expect(store.find("d")!.promoted_to).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(RULES);
  });

  test("an instruction path that kb cannot read leaves only the rules pending, and the next Apply names the step", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const applied = readFileSync(file, "utf8");
    rmSync(file);
    mkdirSync(file);

    const outcome = undoAudit(store, "global");
    expect(outcome).toMatchObject({ status: "undone", undone: { notes: expect.arrayContaining(["a", "b", "c", "d", "e"]), instructions: { error: expect.any(String) }, left: expect.stringContaining("kb can read and write") } });
    expect(lastReceipt(readAudit(store, "global"))).toMatchObject({ notes: [], left: expect.any(String) });
    // The page still loads, with the Undo button and the step left.
    expect(auditData(store, "global")).toMatchObject({ cards: [], result: { undoable: true, left: expect.stringContaining("kb can read and write") } });
    proposeAudit(store, { items: [{ id: "e", action: "rewrite", why: "x", body: "the new body of e" }] }, GLOBAL);
    expect(() => applyAudit(store, "global", { picks: [{ id: "e", action: "rewrite" }] })).toThrow("kb can read and write");

    rmSync(file, { recursive: true });
    writeFileSync(file, applied);
    expect(undoAudit(store, "global")).toMatchObject({ status: "undone", undone: { instructions: { removed: 2 } } });
    expect(readFileSync(file, "utf8")).toBe(RULES);
    expect(lastReceipt(readAudit(store, "global"))!.undone).toBeDefined();
  });

  test("an Apply that changes no byte, in the same second as the last one, shows no Undo", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    putNote(store, { id: "x1", kind: "convention", body: "x1" });
    proposeAudit(store, { items: [{ id: "x1", action: "keep", why: "x" }] }, GLOBAL);
    const result = applyAudit(store, "global", { picks: [{ id: "x1", action: "keep" }] });
    const all = readAll(store);
    all.global!.receipts![0]!.at = result.at;
    writeAll(store, all);
    expect(auditData(store, "global").result?.undoable).toBe(false);
  });

  test("an Apply in a linked worktree of the store stops while a merge waits", () => {
    const repo = tempRepo();
    const linked = join(tempDir(), "linked");
    sh(repo, "git", "worktree", "add", "-q", linked);
    writeFileSync(sh(linked, "git", "rev-parse", "--git-path", "MERGE_HEAD"), "");
    expect(() => refuseGitBusy(new Store(linked), "apply")).toThrow("git has an operation in progress");
  });
});

describe("kb audit undo keeps what a note or another writer still needs", () => {
  /** Propose and apply only promotes: each pair is a note and the section its rule goes to. */
  function promote(store: Store, rules: [id: string, rule: string, section: string][]) {
    const items = rules.map(([id, rule, section]) => ({ id, action: "promote", why: "x", rule, section }));
    proposeAudit(store, { items }, GLOBAL);
    applyAudit(store, "global", { picks: items.map(({ id }) => ({ id, action: "promote" })) });
  }
  const edit = (store: Store, id: string) => {
    const path = join(store.home, `notes/global/${id}.md`);
    writeFileSync(path, readFileSync(path, "utf8").replace(`body of ${id}`, `body of ${id}, edited after the promote`));
  };

  test("two notes with one rule: an edit of the second note keeps the rule", () => {
    const { store, file } = setup();
    promote(store, [["c", "- Keep sentences short.", "Style"], ["d", "- Keep sentences short.", "Style"]]);
    edit(store, "d");

    const outcome = undoAudit(store, "global");
    expect(store.find("d")!.promoted_to).toBeDefined();
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(outcome).toMatchObject({ status: "undone", undone: { instructions: { removed: 0, held: [{ notes: ["d"] }] } } });
  });

  test("a promoted note in the trash keeps its rule, so a restore gets the guidance back", () => {
    const { store, file } = setup();
    promote(store, [["c", "- Keep sentences short.", "Style"]]);
    expect(kb(store, ["trash", "c"]).code).toBe(0);

    expect(undoAudit(store, "global")).toMatchObject({ status: "undone", undone: { instructions: { removed: 0, held: [{ notes: ["c"] }] } } });
    expect(kb(store, ["restore", "c"]).code).toBe(0);
    expect(store.find("c")!.promoted_to).toBeDefined();
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
  });

  test("a file with the note's id that appears at the restore target is not overwritten, and the next undo deletes neither copy", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const b = lastReceipt(readAudit(store, "global"))!.notes.find((note) => note.id === "b")!;
    const active = join(store.home, b.before.path);
    const theirs = textOf(b.before).replace("body of b", "body of b, written by another clone");
    // Another writer creates the file right after the undo looked for it.
    const exists = ((path: fs.PathLike) => {
      const there = realFs.existsSync(path);
      if (path === active && !there && calledFrom("audit-undo.ts")) realFs.writeFileSync(active, theirs);
      return there;
    }) as typeof fs.existsSync;

    const first = withFs({ existsSync: exists }, () => undoAudit(store, "global"));
    expect(readFileSync(active, "utf8")).toBe(theirs);
    expect(filesOf(store, "b").sort()).toEqual([b.before.path, b.after.path].sort());
    expect(first).toMatchObject({ undone: { kept: [{ id: "b", open: true, why: expect.stringContaining(b.before.path) }], left: expect.stringContaining("b") } });

    // The copy in the trash is as the Apply left it, but the undo cannot prove it is the extra copy: both stay, and the user picks.
    const second = undoAudit(store, "global");
    expect(readFileSync(active, "utf8")).toBe(theirs);
    expect(readFileSync(join(store.home, b.after.path), "utf8")).toBe(textOf(b.after));
    expect(second).toMatchObject({ undone: { kept: [{ id: "b", open: true, why: expect.stringContaining(`delete ${b.after.path}`) }] } });
    expect(lastReceipt(readAudit(store, "global"))!.notes.map((note) => note.id)).toEqual(["b"]);
  });

  test("a trash copy edited while the undo restores it is not deleted", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const b = lastReceipt(readAudit(store, "global"))!.notes.find((note) => note.id === "b")!;
    const active = join(store.home, b.before.path);
    const trash = join(store.home, b.after.path);
    const edited = textOf(b.after).replace("body of b", "body of b, edited in the trash");
    // Another writer edits the trash copy right after the undo wrote the restored file.
    const write = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      (realFs.writeFileSync as (...args: unknown[]) => void)(path, ...rest);
      if (typeof path === "string" && path.startsWith(`${active}.`)) realFs.writeFileSync(trash, edited);
    }) as typeof fs.writeFileSync;

    const first = withFs({ writeFileSync: write }, () => undoAudit(store, "global"));
    expect(readFileSync(trash, "utf8")).toBe(edited);
    expect(first).toMatchObject({ undone: { kept: [{ id: "b", open: true }] } });
  });

  test("a held rule that the user moved next to another rule of the Apply keeps that rule", () => {
    const { store, file } = setup();
    writeFileSync(file, "# Rules\n\n## Style\n\n- Never use the em dash.\n\n## Writing\n\n- Be brief.\n");
    promote(store, [["c", "- Keep sentences short.", "Style"], ["d", "- Prefer plain words.", "Writing"]]);
    edit(store, "d");
    // The user moves the rule of d to just below the rule of c.
    const moved = "# Rules\n\n## Style\n\n- Never use the em dash.\n- Keep sentences short.\n- Prefer plain words.\n\n## Writing\n\n- Be brief.\n";
    writeFileSync(file, moved);

    const outcome = undoAudit(store, "global");
    expect(readFileSync(file, "utf8")).toBe(moved);
    expect(outcome).toMatchObject({ undone: { instructions: { removed: 0, kept: 1, held: [{ notes: ["d"] }] } } });
  });

  test("a new section keeps its heading while a held rule sits under it", () => {
    const { store, file } = setup();
    promote(store, [["c", "- Keep sentences short.", "Writing"], ["d", "- Prefer plain words.", "Writing"]]);
    edit(store, "d");

    undoAudit(store, "global");
    expect(readFileSync(file, "utf8")).toBe(`${RULES}\n\n## Writing\n\n- Prefer plain words.\n`);
  });

  test("a new section loses its heading when the held rule below it has a section of its own", () => {
    const { store, file } = setup();
    promote(store, [["c", "- Keep sentences short.", "Writing"], ["d", "- Prefer plain words.", "Testing"]]);
    edit(store, "d");

    undoAudit(store, "global");
    expect(readFileSync(file, "utf8")).toBe(`${RULES}\n\n## Testing\n\n- Prefer plain words.\n`);
  });

  test("an instruction path that became a link after the Apply is not written, and the rules wait", () => {
    const { store, file, picks } = setup();
    applyAudit(store, "global", { picks });
    const applied = readFileSync(file, "utf8");
    const elsewhere = join(tempDir(), "CLAUDE.md");
    writeFileSync(elsewhere, applied);
    rmSync(file);
    symlinkSync(elsewhere, file);

    const outcome = undoAudit(store, "global");
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe(applied);
    expect(outcome).toMatchObject({ undone: { instructions: { removed: 0, error: expect.stringContaining(elsewhere.split("/").slice(-2).join("/")) }, left: expect.any(String) } });
    expect(lastReceipt(readAudit(store, "global"))!.instructions?.splices).toHaveLength(2);
  });

  test("a rule that a repo note moved to the same file stays when the global Apply is undone", () => {
    const { store, file } = setup();
    promote(store, [["c", "- Keep sentences short.", "Style"]]);
    // The repo's CLAUDE.md is the global file, so the repo audit finds the rule there already.
    const dir = tempRepo({ remote: "https://example.com/team/app.git" });
    symlinkSync(file, join(dir, "CLAUDE.md"));
    const scope = "example.com/team/app";
    putNote(store, { id: "r", scope, kind: "convention", body: "body of r" });
    proposeAudit(store, { items: [{ id: "r", action: "promote", why: "x", rule: "- Keep sentences short.", section: "Style" }] }, { scope, root: dir, head: "abc1234" });
    applyAudit(store, scope, { picks: [{ id: "r", action: "promote" }] });

    const outcome = undoAudit(store, "global");
    expect(store.find("c")!.promoted_to).toBeUndefined();
    expect(store.find("r")!.promoted_to).toBe("CLAUDE.md");
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(outcome).toMatchObject({ undone: { instructions: { removed: 0, held: [{ notes: ["r"] }] } } });
  });

  test("a rule that a note moved to a link to the file on another machine stays", () => {
    const { store } = setup();
    const dir = tempRepo({ remote: "https://example.com/team/app.git" });
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "# Agents\n");
    const scope = "example.com/team/app";
    putNote(store, { id: "r", scope, kind: "convention", body: "body of r" });
    proposeAudit(store, { items: [{ id: "r", action: "promote", why: "x", rule: "- Keep sentences short." }] }, { scope, root: dir, head: "abc1234" });
    applyAudit(store, scope, { picks: [{ id: "r", action: "promote" }] });
    // The other machine promoted s through the link. Its note syncs to this machine, and its receipt does not.
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    putNote(store, { id: "s", scope, kind: "convention", body: "body of s", promoted_to: "CLAUDE.md", promoted_rule: ["- Keep sentences short."] });

    const outcome = undoAudit(store, scope);
    expect(store.find("r")!.promoted_to).toBeUndefined();
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(outcome).toMatchObject({ undone: { instructions: { removed: 0, held: [{ notes: ["s"] }] } } });
  });

  test("a rule that a note moved through a link in a linked worktree stays, also after an audit of the main checkout", () => {
    const { store } = setup();
    const main = tempRepo({ remote: "https://example.com/team/app.git" });
    // A newline in the path must not cut it, wherever kb reads the list of worktrees.
    const worktree = join(tempDir(), "work\ntree");
    sh(main, "git", "worktree", "add", "-q", "--detach", worktree);
    const file = join(tempDir(), "rules.md");
    writeFileSync(file, "# Agents\n");
    symlinkSync(file, join(worktree, "AGENTS.md"));
    const scope = "example.com/team/app";
    rememberRepo(store, scope, main);
    for (const id of ["r", "t"]) putNote(store, { id, scope, kind: "convention", body: `body of ${id}` });
    proposeAudit(store, { items: [{ id: "r", action: "promote", why: "x", rule: "- Keep sentences short." }] }, { scope, root: worktree, head: "abc1234" });
    applyAudit(store, scope, { picks: [{ id: "r", action: "promote" }] });
    const applied = lastReceipt(readAudit(store, scope))!.id;
    symlinkSync(file, join(worktree, "CLAUDE.md"));
    putNote(store, { id: "s", scope, kind: "convention", body: "body of s", promoted_to: "CLAUDE.md", promoted_rule: ["- Keep sentences short."] });
    // Neither the newer audit nor the record of the repo names the worktree.
    proposeAudit(store, { items: [{ id: "t", action: "keep", why: "x" }] }, { scope, root: main, head: "abc1234" });

    const outcome = undoAudit(store, scope, applied);
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(outcome).toMatchObject({ undone: { instructions: { removed: 0, held: [{ notes: ["s"] }] } } });
  });

  test("a rule in .claude/CLAUDE.md of a checkout, as the global file, stays for a note moved through a link in a linked worktree of it", () => {
    const { store } = setup();
    const main = tempRepo();
    mkdirSync(join(main, ".claude"));
    const file = join(main, ".claude", "CLAUDE.md");
    writeFileSync(file, "# Rules\n");
    machineConfig(store, { globalInstructions: file, sync: false });
    const worktree = join(tempDir(), "worktree");
    sh(main, "git", "worktree", "add", "-q", "--detach", worktree);
    symlinkSync(file, join(worktree, "AGENTS.md"));
    putNote(store, { id: "g", kind: "convention", body: "body of g" });
    proposeAudit(store, { items: [{ id: "g", action: "promote", why: "x", rule: "- Keep sentences short." }] }, GLOBAL);
    applyAudit(store, "global", { picks: [{ id: "g", action: "promote" }] });
    // The file is in the folder .claude, so its own folder is no checkout. A note of a repo moved its rule through the link.
    putNote(store, { id: "s", scope: "example.com/team/app", kind: "convention", body: "body of s", promoted_to: "AGENTS.md", promoted_rule: ["- Keep sentences short."] });

    const outcome = undoAudit(store, "global");
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(outcome).toMatchObject({ undone: { instructions: { removed: 0, held: [{ notes: ["s"] }] } } });
  });

  test("an undo makes no git call about worktrees: a git that hangs on them changes nothing, and the undo is not slow", () => {
    const { store, file, picks } = setup();
    const before = snapshot(store, file);
    applyAudit(store, "global", { picks });
    const bin = tempDir();
    const marker = join(bin, "called");
    // Every other git call goes through: the undo commits with git. A call about worktrees (worktree, --git-common-dir) is marked, then it hangs.
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *worktree*|*common-dir*) echo "$*" >> ${marker}; exec sleep 15 ;; esac\nexec ${Bun.which("git")} "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const started = Date.now();
    let outcome;
    try {
      outcome = undoAudit(store, "global");
    } finally {
      process.env.PATH = path;
    }
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
    expect(Date.now() - started).toBeLessThan(5000);
    expect(outcome).toMatchObject({ status: "undone", undone: { instructions: { removed: 2 } } });
    expect(snapshot(store, file)).toBe(before);
  });

  test("a rule that a note records under another case of the link's name stays", () => {
    const { store } = setup();
    const dir = tempRepo({ remote: "https://example.com/team/app.git" });
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "# Agents\n");
    const scope = "example.com/team/app";
    putNote(store, { id: "r", scope, kind: "convention", body: "body of r" });
    proposeAudit(store, { items: [{ id: "r", action: "promote", why: "x", rule: "- Keep sentences short." }] }, { scope, root: dir, head: "abc1234" });
    applyAudit(store, scope, { picks: [{ id: "r", action: "promote" }] });
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    // A file system that ignores case finds CLAUDE.md under claude.md. On any other one, a link stands in.
    if (!existsSync(join(dir, "claude.md"))) symlinkSync("CLAUDE.md", join(dir, "claude.md"));
    putNote(store, { id: "s", scope, kind: "convention", body: "body of s", promoted_to: "claude.md", promoted_rule: ["- Keep sentences short."] });

    const outcome = undoAudit(store, scope);
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    expect(outcome).toMatchObject({ undone: { instructions: { removed: 0, held: [{ notes: ["s"] }] } } });
  });

  test("the last copy of a line that another promoted note needs stays, also inside a longer rule of the Apply", () => {
    const { store, file } = setup();
    writeFileSync(file, "# Rules\n\n- Never use the em dash.\n\n## Style\n\n- Be brief.\n");
    // The rule of d is the first line of the rule of c, and the file has it already: only the rule of c goes in.
    promote(store, [["c", "- Never use the em dash.\n- Prefer plain words.", "Style"], ["d", "- Never use the em dash.", "Style"]]);
    edit(store, "d");
    // The user takes out the older copy, so the rule of c holds the only one.
    writeFileSync(file, readFileSync(file, "utf8").replace("# Rules\n\n- Never use the em dash.\n", "# Rules\n"));

    const outcome = undoAudit(store, "global");
    expect(store.find("d")!.promoted_to).toBeDefined();
    expect(readFileSync(file, "utf8")).toContain("- Never use the em dash.");
    expect(outcome).toMatchObject({ undone: { instructions: { removed: 0, held: [{ notes: ["d"] }] } } });
  });

  test("an edit that differs from the Apply only in bytes that decode to the same text is kept", () => {
    const { store } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body: "the new body of a \uFFFD" }] }, GLOBAL);
    applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }] });
    // The user's file has the byte 0xFF where the Apply wrote U+FFFD. Both decode to U+FFFD.
    const path = join(store.home, "notes/global/a.md");
    const bytes = readFileSync(path);
    const at = bytes.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
    const edited = Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 3)]);
    writeFileSync(path, edited);

    const outcome = undoAudit(store, "global");
    expect(readFileSync(path).equals(edited)).toBe(true);
    expect(outcome).toMatchObject({ undone: { kept: [{ id: "a" }] } });
  });

  test("a restored file that another writer replaces before the trash copy goes keeps the trash copy", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const b = lastReceipt(readAudit(store, "global"))!.notes.find((note) => note.id === "b")!;
    const active = join(store.home, b.before.path);
    const theirs = "a file of another writer\n";
    // Right after the link puts the note at its path, another writer puts its own file there.
    const linkSync = ((from: fs.PathLike, to: fs.PathLike) => {
      realFs.linkSync(from, to);
      if (to === active) realFs.writeFileSync(active, theirs);
    }) as typeof fs.linkSync;

    const outcome = withFs({ linkSync }, () => undoAudit(store, "global"));
    expect(readFileSync(active, "utf8")).toBe(theirs);
    expect(readFileSync(join(store.home, b.after.path), "utf8")).toBe(textOf(b.after));
    expect(outcome).toMatchObject({ undone: { kept: [{ id: "b", open: true, why: expect.stringContaining(b.after.path) }] } });
    expect(lastReceipt(readAudit(store, "global"))!.notes.map((note) => note.id)).toEqual(["b"]);
  });

  test("on a file system with no hard links, the note stays in the trash and the receipt waits", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const b = lastReceipt(readAudit(store, "global"))!.notes.find((note) => note.id === "b")!;
    const active = join(store.home, b.before.path);
    const linkSync = (() => {
      throw Object.assign(new Error("links are not supported"), { code: "ENOTSUP" });
    }) as typeof fs.linkSync;

    const outcome = withFs({ linkSync }, () => undoAudit(store, "global"));
    expect(existsSync(active)).toBe(false);
    expect(readFileSync(join(store.home, b.after.path), "utf8")).toBe(textOf(b.after));
    expect(outcome).toMatchObject({ undone: { kept: [{ id: "b", open: true, why: expect.stringContaining("no hard links") }] } });
    expect(lastReceipt(readAudit(store, "global"))!.notes.map((note) => note.id)).toEqual(["b"]);
    const left = lastReceipt(readAudit(store, "global"))!.left!;
    expect(left).toBe(`put b back with mv -n '${store.statePath("undo-b.md")}' '${active}', then run kb audit undo ${lastReceipt(readAudit(store, "global"))!.id} again.`);

    // The user runs the step as the receipt gives it. The copy has the receipt's bytes, so the next undo closes the receipt.
    sh(store.home, "sh", "-c", left.slice(left.indexOf("mv -n "), left.indexOf(", then")));
    expect(undoAudit(store, "global")).toMatchObject({ undone: { notes: ["b"], kept: [] } });
    expect(readFileSync(active, "utf8")).toBe(textOf(b.before));
    expect(kb(store, ["audit", "undo"]).stdout).toContain("nothing to undo");
  });

  test("rules next to a rule that waits for a note with two files all wait, and none is named as moved", () => {
    const { store } = setup();
    promote(store, [["c", "- Keep sentences short.", "Style"], ["d", "- Prefer plain words.", "Style"], ["e", "- Be brief.", "Style"]]);
    writeFileSync(join(store.home, "notes/global/e-copy.md"), readFileSync(join(store.home, "notes/global/e.md")));

    expect(undoAudit(store, "global")).toMatchObject({ undone: { instructions: { removed: 0, kept: 0, waiting: 2, held: [{ notes: ["e"] }] } } });
  });

  test("a rule that waits past a rule another note needs is not named as moved", () => {
    const { store, file } = setup();
    // The rule of d goes into Style between the rule of c and the new section of e.
    promote(store, [["c", "- Keep sentences short.", "Style"], ["e", "- Be brief.", "Testing"], ["d", "- Prefer plain words.", "Style"]]);
    putNote(store, { id: "f", kind: "convention", body: "body of f", promoted_to: "CLAUDE.md", promoted_rule: ["- Prefer plain words."] });
    writeFileSync(join(store.home, "notes/global/e-copy.md"), readFileSync(join(store.home, "notes/global/e.md")));

    expect(undoAudit(store, "global")).toMatchObject({ undone: { instructions: { removed: 0, kept: 0, waiting: 1, held: [{ notes: ["e"] }, { notes: ["f"] }] } } });
    rmSync(join(store.home, "notes/global/e-copy.md"));
    undoAudit(store, "global");
    expect(readFileSync(file, "utf8")).toBe(`${RULES}\n- Prefer plain words.\n`);
  });
});
