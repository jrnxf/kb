// An Apply, an undo or an edit that runs while the store changed under it: each must keep the newer change.
import { describe, expect, mock, setSystemTime, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyAudit, auditData, lastReceipt, proposeAudit, readAll, readAudit } from "../cli/audit.ts";
import { undoAudit } from "../cli/audit-undo.ts";
import type { RepoInfo } from "../cli/scope.ts";
import { KINDS, type Look } from "../hooks/status.ts";
import { Store, dropLock, takeLock } from "../cli/store.ts";
import { deleteNotes, moveScope, tidyTrash, updateNote } from "../cli/write.ts";
import { daysAgo, machineConfig, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

const GLOBAL = { scope: null, root: null, head: null } as unknown as RepoInfo;
const RULES = "# Rules\n\n## Style\n";

function setup() {
  const store = tempStore();
  sh(store.home, "git", "init", "-q", "-b", "main");
  for (const id of ["a", "b", "c", "d"]) putNote(store, { id, kind: "convention", body: `body of ${id}` });
  const file = join(tempDir(), "CLAUDE.md");
  writeFileSync(file, RULES);
  machineConfig(store, { globalInstructions: file, sync: false });
  sh(store.home, "git", "add", "-A");
  sh(store.home, "git", "commit", "-q", "-m", "init");
  return { store, file };
}

const rewrite = (store: Store, id: string, body: string) => {
  proposeAudit(store, { items: [{ id, action: "rewrite", why: "x", body }] }, GLOBAL);
  return applyAudit(store, "global", { picks: [{ id, action: "rewrite" }] }).applyId!;
};

describe("an audit page or an undo that is out of date", () => {
  test("a page loaded before a new proposal cannot approve the rule of the new proposal", () => {
    const { store, file } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "promote", why: "x", rule: "- Use the original rule." }] }, GLOBAL);
    const page = auditData(store, "global");
    proposeAudit(store, { items: [{ id: "a", action: "promote", why: "x", rule: "- Use the replacement rule." }] }, GLOBAL);
    const pick = { id: "a", action: "promote", file: page.cards[0]!.promote!.path };
    expect(() => applyAudit(store, "global", { rev: page.rev, picks: [pick] })).toThrow(/changed after this page loaded/);
    expect(readFileSync(file, "utf8")).toBe(RULES);
    expect(store.find("a")!.promoted_to).toBeUndefined();

    // A page of the new proposal applies it, but only to the file that it showed.
    const fresh = auditData(store, "global");
    const other = join(tempDir(), "AGENTS.md");
    writeFileSync(other, RULES);
    machineConfig(store, { globalInstructions: other });
    expect(() => applyAudit(store, "global", { rev: fresh.rev, picks: [{ ...pick, file: fresh.cards[0]!.promote!.path }] })).toThrow(/changed after this page loaded/);
    machineConfig(store, { globalInstructions: file });
    applyAudit(store, "global", { rev: fresh.rev, picks: [{ ...pick, file: fresh.cards[0]!.promote!.path, fileHash: fresh.cards[0]!.promote!.hash }] });
    expect(readFileSync(file, "utf8")).toContain("- Use the replacement rule.");
  });

  test("a page cannot approve a rule when the anchor check of a rewrite in the same Apply changed the instruction file", () => {
    const store = tempStore();
    sh(store.home, "git", "init", "-q", "-b", "main");
    machineConfig(store, { sync: false });
    const scope = "example.com/team/app";
    const root = tempRepo();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, ".gitattributes"), "*.ts filter=edit\n");
    writeFileSync(join(root, "CLAUDE.md"), RULES);
    sh(root, "git", "add", "-A");
    sh(root, "git", "commit", "-q", "-m", "code");
    const head = sh(root, "git", "rev-parse", "HEAD");
    putNote(store, { id: "r", scope, kind: "convention", body: "body of r", anchors: ["src/a.ts"] });
    putNote(store, { id: "v", scope, kind: "convention", body: "body of v" });
    proposeAudit(store, { items: [{ id: "v", action: "promote", why: "x", rule: "- Keep sentences short.", section: "Style" }, { id: "r", action: "rewrite", why: "x", body: "new body of r" }] }, { scope, root, head } as unknown as RepoInfo);
    const page = auditData(store, scope);
    const promote = page.cards.find((card) => card.id === "v")!.promote!;
    // The git filter of the anchor check edits the file that the page showed.
    sh(root, "git", "config", "filter.edit.smudge", `printf '%s\\n' '- The user line.' >> '${join(root, "CLAUDE.md")}'; cat`);
    const picks = [{ id: "v", action: "promote", file: promote.path, fileHash: promote.hash }, { id: "r", action: "rewrite" }];
    expect(() => applyAudit(store, scope, { rev: page.rev, picks })).toThrow(/changed after this page loaded/);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).not.toContain("- Keep sentences short.");
    expect(store.find("v")!.promoted_to).toBeUndefined();
  });

  test("a page cannot approve a rule after its instruction file changed in place", () => {
    const { store, file } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "promote", why: "x", rule: "- Use the original rule.", section: "Style" }] }, GLOBAL);
    const page = auditData(store, "global");
    const promote = page.cards[0]!.promote!;
    // The same path with new text: the preview no longer shows where the rule goes.
    const edited = "# Rules\n\n## Style\n\n- Never use the original rule.\n";
    writeFileSync(file, edited);
    const pick = { id: "a", action: "promote", file: promote.path, fileHash: promote.hash };
    expect(() => applyAudit(store, "global", { rev: page.rev, picks: [pick] })).toThrow(/changed after this page loaded/);
    expect(readFileSync(file, "utf8")).toBe(edited);
    expect(store.find("a")!.promoted_to).toBeUndefined();
    const fresh = auditData(store, "global").cards[0]!.promote!;
    applyAudit(store, "global", { rev: page.rev, picks: [{ ...pick, fileHash: fresh.hash }] });
    expect(readFileSync(file, "utf8")).toContain("- Use the original rule.");
  });

  test("an older Apply waits for the undo of a newer Apply of the same note, and then undoes", () => {
    const { store } = setup();
    const original = readFileSync(store.find("a")!.path);
    const first = rewrite(store, "a", "one");
    const second = rewrite(store, "a", "two");
    const third = rewrite(store, "a", "one");
    expect(new Set([first, second, third]).size).toBe(3);

    expect(undoAudit(store, null, first)).toMatchObject({ undone: { notes: [], left: expect.stringContaining(`run kb audit undo ${third} first`) } });
    expect(store.find("a")!.body).toBe("one");
    expect(undoAudit(store, null, third).status).toBe("undone");
    expect(undoAudit(store, null, first)).toMatchObject({ undone: { left: expect.stringContaining(`run kb audit undo ${second} first`) } });
    expect(undoAudit(store, null, second).status).toBe("undone");
    expect(undoAudit(store, null, first)).toMatchObject({ undone: { notes: ["a"] } });
    expect(readFileSync(store.find("a")!.path)).toEqual(original);
  });

  test("an older undo waits only for the notes that a newer Apply changed too, and puts the others back", () => {
    const { store } = setup();
    const before = readFileSync(store.find("b")!.path);
    proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body: "one" }, { id: "b", action: "rewrite", why: "x", body: "new b" }] }, GLOBAL);
    const first = applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }, { id: "b", action: "rewrite" }] }).applyId!;
    const second = rewrite(store, "a", "two");
    // A newer Apply of another note: kb status must not send the user to its undo.
    rewrite(store, "c", "new c");
    const outcome = undoAudit(store, null, first);
    expect(outcome).toMatchObject({ undone: { notes: ["b"], left: expect.stringContaining(`run kb audit undo ${second} first`) } });
    expect(readFileSync(store.find("b")!.path)).toEqual(before);
    expect(store.find("a")!.body).toBe("two");
    const blocked = KINDS.find((kind) => kind.id === "audit-blocked")!.find({ store, repo: GLOBAL } as unknown as Look);
    expect(blocked).toEqual([expect.objectContaining({ what: expect.stringContaining(`run kb audit undo ${second} first`), command: `kb audit undo ${second}` })]);
    // The user runs that undo. kb status then sends them back to the older undo, not to the finished one, in its text too.
    expect(undoAudit(store, null, second).status).toBe("undone");
    const after = KINDS.find((kind) => kind.id === "audit-blocked")!.find({ store, repo: GLOBAL } as unknown as Look);
    expect(after).toEqual([expect.objectContaining({ command: `kb audit undo ${first}` })]);
    expect(after[0]!.what).not.toContain(second);
    expect(after[0]!.what).toContain(`run kb audit undo ${first} again`);
    expect(undoAudit(store, null, first)).toMatchObject({ status: "undone", undone: { notes: ["a"] } });
  });

  for (const old of [false, true]) {
    test(`an older undo of three Applies to one note waits for the middle one after the newest undo finishes${old ? ", also in a receipt of an older kb" : ""}`, () => {
      const { store } = setup();
      const first = rewrite(store, "a", "one");
      const second = rewrite(store, "a", "two");
      const third = rewrite(store, "a", "three");
      expect(undoAudit(store, null, first)).toMatchObject({ undone: { left: expect.stringContaining(`run kb audit undo ${third} first`) } });
      if (old) {
        // The receipt as an older kb wrote it: it named only the newest Apply, and kept no step list.
        const file = store.statePath("audits.json");
        const audits = JSON.parse(readFileSync(file, "utf8"));
        Object.assign(audits.global.receipts[0], { left: `run kb audit undo ${third} first, then run kb audit undo ${first} again.`, next: `kb audit undo ${third}`, steps: undefined });
        writeFileSync(file, JSON.stringify(audits));
      }
      expect(undoAudit(store, null, third).status).toBe("undone");
      const blocked = KINDS.find((kind) => kind.id === "audit-blocked")!.find({ store, repo: GLOBAL } as unknown as Look);
      expect(blocked).toEqual([expect.objectContaining({ command: `kb audit undo ${second}`, what: expect.stringContaining(`run kb audit undo ${second} first`) })]);
      expect(blocked[0]!.what).not.toContain(third);
    });
  }

  test("an older undo that an older kb left with no step list stops naming a newer undo once that undo finishes", () => {
    const { store } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body: "one" }, { id: "b", action: "rewrite", why: "x", body: "new b" }] }, GLOBAL);
    const first = applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }, { id: "b", action: "rewrite" }] }).applyId!;
    const second = rewrite(store, "a", "two");
    expect(undoAudit(store, null, first)).toMatchObject({ undone: { left: expect.stringContaining(`run kb audit undo ${second} first`) } });
    // The receipt as kb wrote it before it kept the steps: the text and the next command only.
    const file = store.statePath("audits.json");
    const audits = JSON.parse(readFileSync(file, "utf8"));
    for (const each of audits.global.receipts) delete each.steps;
    writeFileSync(file, JSON.stringify(audits));
    const blocked = () => KINDS.find((kind) => kind.id === "audit-blocked")!.find({ store, repo: GLOBAL } as unknown as Look);
    expect(blocked()).toEqual([expect.objectContaining({ command: `kb audit undo ${second}` })]);
    expect(undoAudit(store, null, second).status).toBe("undone");
    expect(blocked()).toEqual([expect.objectContaining({ command: `kb audit undo ${first}` })]);
    expect(blocked()[0]!.what).not.toContain(second);
    expect(undoAudit(store, null, first)).toMatchObject({ status: "undone", undone: { notes: ["a"] } });
  });

  test("an older undo waits for a newer Apply of the same note in another scope, after the note moved there and back", () => {
    // A frozen clock: each rewrite writes the same time, so the note can come back with the exact bytes of the first Apply.
    setSystemTime(new Date("2026-11-30T12:00:00Z"));
    try {
      const store = tempStore();
      sh(store.home, "git", "init", "-q", "-b", "main");
      const [one, two] = ["example.com/team/one", "example.com/team/two"];
      putNote(store, { id: "a", scope: one, kind: "convention", body: "body of a" });
      machineConfig(store, { sync: false });
      const rewriteIn = (scope: string, body: string) => {
        proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body }] }, { scope, root: null, head: null } as unknown as RepoInfo);
        return applyAudit(store, scope, { picks: [{ id: "a", action: "rewrite" }] }).applyId!;
      };
      const first = rewriteIn(one, "one");
      const firstAfter = readFileSync(store.find("a")!.path);
      moveScope(store, one, two);
      rewriteIn(two, "two");
      const latest = rewriteIn(two, "one");
      moveScope(store, two, one);
      // The note has the bytes that the first Apply left, but the newest Apply wrote them.
      expect(readFileSync(store.find("a")!.path)).toEqual(firstAfter);

      expect(undoAudit(store, null, first)).toMatchObject({ undone: { notes: [], left: expect.stringContaining(`run kb audit undo ${latest} first`) } });
      expect(readFileSync(store.find("a")!.path)).toEqual(firstAfter);
    } finally {
      setSystemTime();
    }
  });

  test("two promotes of one rule, undone oldest first, take the rule out", () => {
    const { store, file } = setup();
    proposeAudit(store, { items: [{ id: "c", action: "promote", why: "x", rule: "- Keep sentences short.", section: "Style" }] }, GLOBAL);
    const first = applyAudit(store, "global", { picks: [{ id: "c", action: "promote" }] }).applyId!;
    proposeAudit(store, { items: [{ id: "d", action: "promote", why: "x", rule: "- Keep sentences short.", section: "Style" }] }, GLOBAL);
    const second = applyAudit(store, "global", { picks: [{ id: "d", action: "promote" }] }).applyId!;

    undoAudit(store, null, first);
    // d still needs the rule.
    expect(readFileSync(file, "utf8")).toContain("- Keep sentences short.");
    undoAudit(store, null, second);
    expect(readFileSync(file, "utf8")).toBe(RULES);
  });

  test("a rule promoted once through a CLAUDE.md link and once through the AGENTS.md it leads to stays for the note that still needs it", () => {
    const { store } = setup();
    const dir = tempDir();
    const agents = join(dir, "AGENTS.md");
    writeFileSync(agents, RULES);
    const rule = "- Keep sentences short.";
    const promote = (id: string) => {
      proposeAudit(store, { items: [{ id, action: "promote", why: "x", rule, section: "Style" }] }, GLOBAL);
      return applyAudit(store, "global", { picks: [{ id, action: "promote" }] }).applyId!;
    };
    // The first rule goes straight into AGENTS.md, and a second note reuses it through a link.
    machineConfig(store, { globalInstructions: agents });
    const first = promote("c");
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    machineConfig(store, { globalInstructions: join(dir, "CLAUDE.md") });
    const second = promote("d");
    expect([store.find("c")!.promoted_to, store.find("d")!.promoted_to]).toEqual(["AGENTS.md", "CLAUDE.md"]);

    undoAudit(store, null, second);
    // c is still moved to the same file: its rule stays.
    expect(readFileSync(agents, "utf8")).toContain(rule);
    undoAudit(store, null, first);
    expect(readFileSync(agents, "utf8")).toBe(RULES);

    // A note that reused the user's own line: its receipt names its file too, so a later Apply's
    // copy of the line stays for it after the user took their line out.
    writeFileSync(agents, `${RULES}\n${rule}\n`);
    machineConfig(store, { globalInstructions: agents });
    promote("a");
    expect(lastReceipt(readAudit(store, "global"))!.instructions).toMatchObject({ path: agents, reused: ["a"] });
    writeFileSync(agents, RULES);
    machineConfig(store, { globalInstructions: join(dir, "CLAUDE.md") });
    undoAudit(store, null, promote("b"));
    expect(readFileSync(agents, "utf8")).toContain(rule);
  });

  test("two scopes that promote one rule into two files: each undo takes the rule out of its own file", () => {
    const store = tempStore();
    sh(store.home, "git", "init", "-q", "-b", "main");
    machineConfig(store, { sync: false });
    const [one, two] = ["example.com/team/one", "example.com/team/two"];
    const roots = [tempDir(), tempDir()];
    for (const root of roots) writeFileSync(join(root, "CLAUDE.md"), RULES);
    putNote(store, { id: "x", scope: one, kind: "convention", body: "body of x" });
    putNote(store, { id: "y", scope: two, kind: "convention", body: "body of y" });
    const promote = (scope: string, root: string, id: string) => {
      proposeAudit(store, { items: [{ id, action: "promote", why: "x", rule: "- Keep sentences short.", section: "Style" }] }, { scope, root, head: null } as unknown as RepoInfo);
      return applyAudit(store, scope, { picks: [{ id, action: "promote" }] }).applyId!;
    };
    const first = promote(one, roots[0]!, "x");
    const second = promote(two, roots[1]!, "y");
    // y is marked as moved to a CLAUDE.md, but to the other one: the first file does not hold its rule.
    undoAudit(store, null, first);
    expect(readFileSync(join(roots[0]!, "CLAUDE.md"), "utf8")).toBe(RULES);
    undoAudit(store, null, second);
    expect(readFileSync(join(roots[1]!, "CLAUDE.md"), "utf8")).toBe(RULES);
  });

  test("a promote that stopped after it marked its note, of a rule that an earlier Apply added to the same file, takes the rule out at its undo", () => {
    const store = tempStore();
    sh(store.home, "git", "init", "-q", "-b", "main");
    machineConfig(store, { sync: false });
    const root = tempDir();
    writeFileSync(join(root, "CLAUDE.md"), RULES);
    putNote(store, { id: "x", scope: "example.com/team/one", kind: "convention", body: "body of x" });
    putNote(store, { id: "y", scope: "example.com/team/two", kind: "convention", body: "body of y" });
    const promote = (scope: string, id: string) => {
      proposeAudit(store, { items: [{ id, action: "promote", why: "x", rule: "- Keep sentences short.", section: "Style" }] }, { scope, root, head: null } as unknown as RepoInfo);
      return applyAudit(store, scope, { picks: [{ id, action: "promote" }] }).applyId!;
    };
    const first = promote("example.com/team/one", "x");
    const second = promote("example.com/team/two", "y");
    // The second Apply stopped after it marked y: its receipt is still pending. Its rule is the first Apply's, which kb wrote.
    const path = store.statePath("audits.json");
    const all = JSON.parse(readFileSync(path, "utf8"));
    const receipt = all["example.com/team/two"].receipts[0];
    all["example.com/team/two"].receipts[0] = { ...receipt, pending: true, instructions: { ...receipt.instructions, written: undefined } };
    writeFileSync(path, JSON.stringify(all));
    undoAudit(store, null, first);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toContain("- Keep sentences short.");
    undoAudit(store, null, second);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe(RULES);
  });

  test("a pending Apply older than the trash keeps notes keeps its receipt and its trash file", () => {
    const { store } = setup();
    const before = readFileSync(store.find("b")!.path);
    proposeAudit(store, { items: [{ id: "b", action: "trash", why: "x" }] }, GLOBAL);
    applyAudit(store, "global", { picks: [{ id: "b", action: "trash" }] });
    const path = store.statePath("audits.json");
    const all = JSON.parse(readFileSync(path, "utf8"));
    all.global.receipts[0] = { ...all.global.receipts[0], pending: true, at: daysAgo(40) };
    writeFileSync(path, JSON.stringify(all));

    // A rename keeps the bytes: the trash file is still the only copy that the undo can restore.
    const trashed = store.find("b")!.path;
    renameSync(trashed, join(dirname(trashed), "renamed.md"));
    const later = new Date(Date.now() + 40 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    // An Apply holds the lock from its receipt to its last write: the trash waits for it, and clears nothing.
    const lock = store.statePath("git-lock");
    const token = takeLock(lock)!;
    const other = new Store(store.home);
    other.gitLockWaitMs = 50;
    all.global.receipts[0].pending = undefined;
    writeFileSync(path, JSON.stringify(all));
    expect(tidyTrash(other, later)).toEqual([]);
    dropLock(lock, token);
    all.global.receipts[0].pending = true;
    writeFileSync(path, JSON.stringify(all));

    tidyTrash(store, later);
    expect(lastReceipt(readAudit(store, "global"))?.pending).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).global.receipts).toHaveLength(1);
    expect(store.find("b")?.trashed).toBe(true);
    expect(undoAudit(store, "global").status).toBe("undone");
    expect(readFileSync(store.find("b")!.path)).toEqual(before);
  });
});

describe("an edit while an Apply writes", () => {
  test("a kb add that runs while an Apply writes waits for the lock, and its edit is not lost", () => {
    const { store } = setup();
    proposeAudit(store, { items: ["a", "b"].map((id) => ({ id, action: "rewrite", why: "x", body: `the audit's body of ${id}` })) }, GLOBAL);
    // A second Store is a second kb process: it does not share this one's hold on the lock.
    const other = new Store(store.home);
    other.gitLockWaitMs = 50;
    const track = store.track.bind(store);
    let edit: unknown = "not run";
    store.track = (path: string) => {
      track(path);
      if (edit !== "not run") return;
      try {
        edit = updateNote(other, { id: "b", body: "the user's own body of b" }, { scope: null, head: null });
      } catch (error) {
        edit = error;
      }
    };
    applyAudit(store, "global", { picks: ["a", "b"].map((id) => ({ id, action: "rewrite" })) });
    // The edit waited for the lock and said so. It wrote nothing, so the user can run it again.
    expect(String(edit)).toContain("another kb command holds the store");
    expect(store.find("b")!.body).toBe("the audit's body of b");
    expect(readAll(store).global!.receipts).toHaveLength(1);
  });

  test("a note deleted while an Apply writes does not come back from the Apply's plan", () => {
    const { store } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body: "the audit's body of a" }, { id: "b", action: "trash", why: "x" }, { id: "c", action: "trash", why: "x" }] }, GLOBAL);
    const other = new Store(store.home);
    other.gitLockWaitMs = 50;
    const track = store.track.bind(store);
    let deleted: unknown = "not run";
    store.track = (path: string) => {
      track(path);
      if (deleted !== "not run") return;
      // Once a is written: kb delete in another process, and a delete by hand that takes no lock.
      try {
        deleted = deleteNotes(other, ["b"]);
      } catch (error) {
        deleted = error;
      }
      rmSync(store.find("c")!.path);
    };
    const result = applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }, { id: "b", action: "trash" }, { id: "c", action: "trash" }] });
    // kb delete waited for the lock and said so. The Apply trashed b as planned, and the next delete takes it.
    expect(String(deleted)).toContain("holds the store's lock");
    expect(store.find("b")?.trashed).toBe(true);
    expect(deleteNotes(store, ["b"])).toEqual(["b"]);
    // c went while the Apply wrote: it stays gone, and the receipt and the result leave it out.
    expect(store.find("c")).toBeUndefined();
    expect(result.trashed).toEqual(["b"]);
    expect(result.skipped).toEqual([{ id: "c", why: expect.stringContaining("changed while") }]);
    expect(lastReceipt(readAudit(store, "global"))!.notes.map((note) => note.id)).toEqual(["a", "b"]);
  });

  test("an edit after the Apply checked a note's revision stays, and the Apply skips that note", () => {
    const { store } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body: "the audit's body of a" }, { id: "b", action: "trash", why: "x" }] }, GLOBAL);
    const notePath = store.notePath.bind(store);
    let edited = false;
    // The plan of b runs after the plan of a checked a's revision: the user saves an edit of a then.
    store.notePath = ((note, trashed) => {
      if (!edited && note.id === "b" && trashed) {
        edited = true;
        writeFileSync(store.find("a")!.path, readFileSync(store.find("a")!.path, "utf8").replace("body of a", "the user's edit of a"));
      }
      return notePath(note, trashed);
    }) as Store["notePath"];
    const result = applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }, { id: "b", action: "trash" }] });
    expect(edited).toBe(true);
    expect(store.find("a")!.body).toBe("the user's edit of a");
    expect(result.rewritten).toEqual([]);
    expect(result.trashed).toEqual(["b"]);
    expect(result.skipped).toEqual([{ id: "a", why: expect.stringContaining("changed while") }]);
  });

  test("a promote that creates CLAUDE.md leaves a CLAUDE.md that the user made after the plan, and changes nothing", () => {
    const store = tempStore();
    sh(store.home, "git", "init", "-q", "-b", "main");
    machineConfig(store, { sync: false });
    const scope = "example.com/team/app";
    const root = tempRepo();
    const head = sh(root, "git", "rev-parse", "HEAD");
    putNote(store, { id: "v", scope, kind: "convention", body: "body of v" });
    putNote(store, { id: "w", scope, kind: "convention", body: "body of w" });
    proposeAudit(store, { items: [{ id: "v", action: "promote", why: "x", rule: "- Keep sentences short." }, { id: "w", action: "trash", why: "x" }] }, { scope, root, head } as unknown as RepoInfo);
    const mine = "# The user's own rules\n";
    const notePath = store.notePath.bind(store);
    // The plan of v found no CLAUDE.md. The user makes one while the plan of w runs.
    store.notePath = ((note, trashed) => {
      if (note.id === "w" && trashed) writeFileSync(join(root, "CLAUDE.md"), mine);
      return notePath(note, trashed);
    }) as Store["notePath"];
    expect(() => applyAudit(store, scope, { picks: [{ id: "v", action: "promote" }, { id: "w", action: "trash" }] })).toThrow(/changed while kb applied/);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe(mine);
    expect(store.find("v")!.promoted_to).toBeUndefined();
    expect(store.find("w")!.trashed).toBe(false);
    expect(lastReceipt(readAudit(store, scope))).toBeUndefined();
  });

  /** A repo with no CLAUDE.md and the proposal to promote v into a new one. node:fs answers with `fake` while the Apply runs. */
  const createWith = (fake: (real: typeof fs) => Partial<typeof fs>) => {
    const store = tempStore();
    sh(store.home, "git", "init", "-q", "-b", "main");
    machineConfig(store, { sync: false });
    const scope = "example.com/team/app";
    const root = tempRepo();
    putNote(store, { id: "v", scope, kind: "convention", body: "body of v" });
    proposeAudit(store, { items: [{ id: "v", action: "promote", why: "x", rule: "- Keep sentences short." }] }, { scope, root, head: sh(root, "git", "rev-parse", "HEAD") } as unknown as RepoInfo);
    const real = { ...fs };
    const apply = () => {
      mock.module("node:fs", () => ({ ...real, ...fake(real) }));
      try {
        return applyAudit(store, scope, { picks: [{ id: "v", action: "promote" }] });
      } finally {
        mock.module("node:fs", () => real);
      }
    };
    return { store, scope, root, apply };
  };
  const temps = (root: string) => fs.readdirSync(root).filter((name) => name.startsWith(".CLAUDE.md.kb-"));
  const failure = (code: string) => Object.assign(new Error(`${code}: test`), { code });

  test("a promote that creates CLAUDE.md where hard links fail creates no file and no receipt, and the promote waits with the reason", () => {
    const { store, scope, root, apply } = createWith((real) => ({
      linkSync: (from: fs.PathLike, to: fs.PathLike) => {
        if (String(to).endsWith("/CLAUDE.md")) throw failure("EPERM");
        return real.linkSync(from, to);
      },
    }));
    expect(apply).toThrow(/kb could not create .*CLAUDE\.md here without risk to a file you save at the same time/);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
    expect(temps(root)).toEqual([]);
    expect(store.find("v")!.promoted_to).toBeUndefined();
    const audit = readAudit(store, scope)!;
    expect(audit.receipts).toBeUndefined();
    expect(audit.result).toBeUndefined();
    expect(audit.items).toEqual([expect.objectContaining({ id: "v", action: "promote" })]);
  });

  test("a promote whose new CLAUDE.md fills the disk part way leaves no file, no temp file and no receipt", () => {
    const { store, scope, root, apply } = createWith((real) => ({
      writeFileSync: (path: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
        const temp = typeof path === "number" || String(path).includes(".CLAUDE.md.kb-");
        if (!temp || !String(data).includes("Keep sentences short")) return real.writeFileSync(path, data, options);
        real.writeFileSync(path, String(data).slice(0, 4), options);
        throw failure("ENOSPC");
      },
    }));
    expect(apply).toThrow(/ENOSPC/);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
    expect(temps(root)).toEqual([]);
    expect(readAudit(store, scope)!.receipts).toBeUndefined();
  });

  test("a promote that created CLAUDE.md keeps its receipt when kb cannot remove the temp file", () => {
    const { store, scope, root, apply } = createWith((real) => ({
      rmSync: (path: fs.PathLike, options?: fs.RmOptions) => {
        if (String(path).includes(".CLAUDE.md.kb-")) throw failure("EBUSY");
        return real.rmSync(path, options);
      },
    }));
    const result = apply();
    expect(result.promoted).toEqual(["v"]);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toContain("- Keep sentences short.");
    expect(lastReceipt(readAudit(store, scope))!.id).toBe(result.applyId!);
    expect(undoAudit(store, scope, result.applyId!)).toMatchObject({ status: "undone" });
  });

  test("a merge whose partner changes as it writes keeps the edit, supersedes only the moved partner, and its undo takes the writes back", () => {
    const { store } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "merge", merge: ["b", "c"], why: "x", body: "the merged body of a, b and c" }] }, GLOBAL);
    const [a, b] = [readFileSync(store.find("a")!.path), readFileSync(store.find("b")!.path)];
    const [bPath, cPath] = [store.find("b")!.path, store.find("c")!.path];
    const track = store.track.bind(store);
    store.track = (path: string) => {
      track(path);
      // b is in the trash now: the user saves an edit of c before the Apply moves it there too.
      if (path === bPath && !readFileSync(cPath, "utf8").includes("the user's edit")) writeFileSync(cPath, readFileSync(cPath, "utf8").replace("body of c", "the user's edit of c"));
    };
    const result = applyAudit(store, "global", { picks: [{ id: "a", action: "merge" }] });
    store.track = track;
    expect(store.find("a")!).toMatchObject({ body: "the merged body of a, b and c", supersedes: ["b"] });
    expect(store.find("b")!.trashed).toBe(true);
    expect(store.find("c")!).toMatchObject({ body: "the user's edit of c", trashed: false });
    expect(result.merged).toEqual([{ kept: "a", trashed: ["b"] }]);
    expect(result.skipped).toEqual([{ id: "c", why: expect.stringContaining("changed while") }]);
    expect(result.stopped).toEqual([
      `kb finished the merge of a only in part, because c changed while kb applied it. kb wrote a and moved b to the trash. kb skipped c, which stays as it is now. Run kb audit undo ${result.applyId} to take back what kb wrote.`,
    ]);

    expect(undoAudit(store, null, result.applyId!)).toMatchObject({ status: "undone", undone: { notes: ["b", "a"] } });
    expect(readFileSync(store.find("a")!.path)).toEqual(a);
    expect(store.find("b")!.trashed).toBe(false);
    expect(readFileSync(store.find("b")!.path)).toEqual(b);
    expect(store.find("c")!.body).toBe("the user's edit of c");
  });

  test("a merge whose keeper changes while kb writes its revised receipt keeps the keeper's edit", () => {
    const { store } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "merge", merge: ["b", "c"], why: "x", body: "the merged body of a, b and c" }] }, GLOBAL);
    const [aPath, bPath, cPath] = [store.find("a")!.path, store.find("b")!.path, store.find("c")!.path];
    const edit = (path: string, id: string) => writeFileSync(path, readFileSync(path, "utf8").replace(`body of ${id}`, `the user's edit of ${id}`));
    const [track, statePath] = [store.track.bind(store), store.statePath.bind(store)];
    let armed = false;
    // b moved: the user edits c, so kb revises the keeper's receipt. The user saves a while kb writes that receipt.
    store.track = (path: string) => {
      track(path);
      if (path === bPath && !armed) {
        edit(cPath, "c");
        armed = true;
      }
    };
    store.statePath = (name: string) => {
      if (armed && name === "audits.json" && !readFileSync(aPath, "utf8").includes("the user's edit")) edit(aPath, "a");
      return statePath(name);
    };
    const result = applyAudit(store, "global", { picks: [{ id: "a", action: "merge" }] });
    store.track = track;
    store.statePath = statePath;
    expect(store.find("a")!.body).toBe("the user's edit of a");
    expect(result).toMatchObject({ merged: [], trashed: ["b"] });
    expect(result.stopped).toEqual([
      `kb finished the merge of a only in part, because c, a changed while kb applied it. kb moved b to the trash. kb skipped c, a, which stay as they are now. Run kb audit undo ${result.applyId} to take back what kb wrote.`,
    ]);
    expect(undoAudit(store, null, result.applyId!)).toMatchObject({ status: "undone", undone: { notes: ["b"] } });
    expect(store.find("a")!.body).toBe("the user's edit of a");
  });

  test("a merge whose keeper changes after its partners moved keeps the edit, counts the partners as trashed, and its undo puts them back", () => {
    const { store } = setup();
    proposeAudit(store, { items: [{ id: "a", action: "merge", merge: ["b", "c"], why: "x", body: "the merged body of a, b and c" }] }, GLOBAL);
    const [aPath, cPath] = [store.find("a")!.path, store.find("c")!.path];
    const track = store.track.bind(store);
    store.track = (path: string) => {
      track(path);
      if (path === cPath && !readFileSync(aPath, "utf8").includes("the user's edit")) writeFileSync(aPath, readFileSync(aPath, "utf8").replace("body of a", "the user's edit of a"));
    };
    const result = applyAudit(store, "global", { picks: [{ id: "a", action: "merge" }] });
    store.track = track;
    expect(store.find("a")!.body).toBe("the user's edit of a");
    expect(store.find("a")!.supersedes).toBeUndefined();
    expect(result).toMatchObject({ merged: [], trashed: ["b", "c"], skipped: [{ id: "a", why: expect.stringContaining("changed while") }] });
    expect(result.stopped).toEqual([
      `kb finished the merge of a only in part, because a changed while kb applied it. kb moved b, c to the trash. kb skipped a, which stays as it is now. Run kb audit undo ${result.applyId} to take back what kb wrote.`,
    ]);
    expect(undoAudit(store, null, result.applyId!)).toMatchObject({ status: "undone", undone: { notes: ["b", "c"] } });
    expect(store.find("b")!.trashed).toBe(false);
    expect(store.find("c")!.trashed).toBe(false);
    expect(store.find("a")!.body).toBe("the user's edit of a");
  });

  test("a note with a byte that is not UTF-8 is no edit: the Apply rewrites it, and the undo puts back its exact bytes", () => {
    const { store } = setup();
    const path = store.find("a")!.path;
    const raw = Buffer.concat([readFileSync(path).subarray(0, -1), Buffer.from([0x20, 0xe9, 0x0a])]);
    writeFileSync(path, raw);
    proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body: "new a" }] }, GLOBAL);
    const result = applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }] });
    expect(result.rewritten).toEqual(["a"]);
    expect(result.skipped).toBeUndefined();
    expect(store.find("a")!.body).toBe("new a");
    expect(undoAudit(store, null, result.applyId!)).toMatchObject({ status: "undone", undone: { notes: ["a"] } });
    expect(readFileSync(path)).toEqual(raw);
  });

  test("a byte that is not UTF-8 and changes after the proposal is an edit: the Apply skips the note and keeps the new byte", () => {
    const { store } = setup();
    const path = store.find("a")!.path;
    const head = readFileSync(path).subarray(0, -1);
    const raw = (byte: number) => Buffer.concat([head, Buffer.from([0x20, byte, 0x0a])]);
    writeFileSync(path, raw(0xe9));
    proposeAudit(store, { items: [{ id: "a", action: "rewrite", why: "x", body: "new a" }] }, GLOBAL);
    // Both bytes decode to the same replacement character.
    writeFileSync(path, raw(0xea));
    const result = applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }] });
    expect(result.rewritten).toEqual([]);
    expect(result.skipped).toEqual([{ id: "a", why: expect.stringContaining("changed after the agent proposed it") }]);
    expect(readFileSync(path)).toEqual(raw(0xea));
  });
});
