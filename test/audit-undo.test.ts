import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AppliedNote, applyAudit, auditData, proposeAudit, readAudit } from "../cli/audit.ts";
import { undoAudit } from "../cli/audit-undo.ts";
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
    expect(readAudit(store, "global")!.applied!.pending).toBeUndefined();

    const outcome = undoAudit(store, "global");
    expect(outcome).toMatchObject({ status: "undone", undone: { kept: [], instructions: { removed: 2, gone: 0, kept: 0 } } });
    expect(snapshot(store, file)).toBe(before);
    expect(sh(store.home, "git", "log", "-1", "--format=%s")).toBe("kb: undo the apply of the audit of global");
    expect(sh(store.home, "git", "status", "--porcelain")).toBe("");
    expect(auditData(store, "global").result).toMatchObject({ undoable: false, undone: { notes: expect.arrayContaining(["a", "b", "c", "d", "e"]) } });
    // The used receipt keeps no note text.
    expect(readAudit(store, "global")!.applied!.notes).toEqual([]);

    expect(undoAudit(store, "global")).toMatchObject({ status: "nothing", reason: expect.stringContaining("taken back") });
    expect(sh(store.home, "git", "rev-list", "--count", "HEAD")).toBe("3");
  });

  test("an Apply that changes no byte keeps the receipt of the last Apply that did", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const receipt = readAudit(store, "global")!.applied!.id;
    putNote(store, { id: "x1", kind: "convention", body: "x1" });
    proposeAudit(store, { items: [{ id: "x1", action: "keep", why: "x" }] }, GLOBAL);
    applyAudit(store, "global", { picks: [{ id: "x1", action: "keep" }] });
    expect(readAudit(store, "global")!.applied!.id).toBe(receipt);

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
    expect(readAudit(store, "global")!.applied!.undone).toBeUndefined();
  });

  test("a receipt older than the trash keeps notes is deleted from the audits file", () => {
    const { store, picks } = setup();
    applyAudit(store, "global", { picks });
    const path = store.statePath("audits.json");
    const all = JSON.parse(readFileSync(path, "utf8"));
    all.global.applied.at = daysAgo(40);
    writeFileSync(path, JSON.stringify(all));
    expect(readAudit(store, "global")!.applied).toBeUndefined();

    tidyTrash(store);
    expect(JSON.parse(readFileSync(path, "utf8")).global.applied).toBeUndefined();
  });

  test("an Apply stops while the last Apply is pending, before any write, and the undo still works", () => {
    const { store, file, picks } = setup();
    const before = snapshot(store, file);
    applyAudit(store, "global", { picks });
    const path = store.statePath("audits.json");
    const all = JSON.parse(readFileSync(path, "utf8"));
    all.global.applied.pending = true;
    writeFileSync(path, JSON.stringify(all));
    proposeAudit(store, { items: [{ id: "e", action: "rewrite", why: "x", body: "the new body of e" }] }, GLOBAL);
    const applied = snapshot(store, file);

    expect(() => applyAudit(store, "global", { picks: [{ id: "e", action: "rewrite" }] })).toThrow("stopped half way. Run kb audit undo first");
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

/** Each note of the receipt has one file, at its place and with its text before the Apply. */
function expectAllBefore(store: Store, notes: AppliedNote[]): void {
  const wrong = notes.filter(({ id, before }) => {
    const files = filesOf(store, id);
    return files.length !== 1 || files[0] !== before.path || readFileSync(join(store.home, before.path), "utf8") !== before.text;
  });
  expect(wrong.map((note) => `${note.id}: ${filesOf(store, note.id).join(", ")}`)).toEqual([]);
}

const atAfter = (store: Store, notes: AppliedNote[]) => notes.filter(({ after }) => existsSync(join(store.home, after.path)) && readFileSync(join(store.home, after.path), "utf8") === after.text).length;

describe("a stopped Apply or undo converges", () => {
  test("an undo killed half way, then a sync, then a second undo: every note is back, none lost or doubled", async () => {
    process.env.KB_NO_SYNC = "1";
    try {
      const { store, picks } = bigStore(300);
      applyAudit(store, "global", { picks });
      const notes = readAudit(store, "global")!.applied!.notes;
      expect(notes.length).toBe(300);

      const first = notes[0]!;
      const path = join(store.home, first.before.path);
      await killWhen([MAIN, "audit", "undo"], store, () => existsSync(path) && readFileSync(path, "utf8") === first.before.text);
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
      const receipt = readAudit(store, "global")!.applied!;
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
