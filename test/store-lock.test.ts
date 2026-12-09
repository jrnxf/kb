// Each kb command that writes the store holds its lock from its first read to its last write, so an
// edit of another kb command never gets lost. A second Store stands in for a second process.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyAudit, proposeAudit } from "../cli/audit.ts";
import { recordInLedger, sha256, undoRecovery } from "../cli/recovery.ts";
import { type RepoInfo, headOf } from "../cli/scope.ts";
import { readLog } from "../cli/log.ts";
import { Store, type StoredNote } from "../cli/store.ts";
import { checkedHashes, confirmNotes, createNote, moveNotes, moveScope, recordVerdict, trashProject, updateNote, verifyNotes } from "../cli/write.ts";
import { machineConfig, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

const SCOPE = "example.com/team/app";
const EDIT = "the body that another kb command wrote";

function setup() {
  const store = tempStore();
  sh(store.home, "git", "init", "-q", "-b", "main");
  machineConfig(store, { sync: false });
  putNote(store, { id: "n", scope: SCOPE, kind: "convention", body: "the old body", unconfirmed: true });
  sh(store.home, "git", "add", "-A");
  sh(store.home, "git", "commit", "-q", "-m", "init");
  const other = new Store(store.home);
  other.gitLockWaitMs = 50;
  return { store, other };
}

/** Just before `store` writes its first note, `other` edits the note. */
function raceFirstWrite(store: Store, other: Store): { error?: unknown } {
  const race: { error?: unknown; done?: boolean } = {};
  const before = () => {
    if (race.done) return;
    race.done = true;
    try {
      updateNote(other, { id: "n", body: EDIT }, { scope: null, head: null });
    } catch (error) {
      race.error = error;
    }
  };
  const writeNote = store.writeNote.bind(store);
  const move = store.move.bind(store);
  store.writeNote = (...args) => (before(), writeNote(...args));
  store.move = (...args) => (before(), move(...args));
  return race;
}

/** Run `fn` once, just before `store` first asks for its lock: after the reads that kb makes before the lock. */
function beforeLock(store: Store, fn: () => void): void {
  const withGitLock = store.withGitLock.bind(store);
  let done = false;
  store.withGitLock = (inner) => {
    if (!done) {
      done = true;
      fn();
    }
    return withGitLock(inner);
  };
}

/** A checkout with one anchored file, and a commit that changes it. */
function anchoredRepo() {
  const root = tempRepo();
  mkdirSync(join(root, "src"));
  let n = 0;
  const commit = () => {
    writeFileSync(join(root, "src", "a.ts"), `export const a = ${++n};\n`);
    sh(root, "git", "add", "-A");
    sh(root, "git", "commit", "-q", "-m", `commit ${n}`);
    return sh(root, "git", "rev-parse", "--short", "HEAD");
  };
  return { root, commit, first: commit() };
}

const find = (store: Store) => () => [store.find("n")].filter((note): note is StoredNote => note !== undefined);

const writers: [string, (store: Store) => unknown, (store: Store) => StoredNote | undefined][] = [
  ["kb verify", (store) => verifyNotes(store, find(store), { head: null, root: null }, undefined), (store) => store.find("n")],
  ["kb verdict helped", (store) => confirmNotes(store, ["n"], undefined), (store) => store.find("n")],
  ["kb trash", (store) => moveNotes(store, ["n"], true), (store) => store.find("n")],
  ["kb trash --scope", (store) => trashProject(store, SCOPE), (store) => store.find("n")],
  ["kb scope move", (store) => moveScope(store, SCOPE, "example.com/team/renamed"), (store) => store.find("n")],
];

describe("a kb writer and an edit of another kb command at the same time", () => {
  for (const [name, write, after] of writers) {
    test(`${name} loses no edit`, () => {
      const { store, other } = setup();
      const race = raceFirstWrite(store, other);
      write(store);
      // Either the edit waited and gave up with nothing written, or the note holds it now.
      if (race.error) expect(String(race.error)).toContain("holds the store");
      else expect(after(store)!.body).toBe(EDIT);
    });
  }
});

describe("the undo of a recovery and an edit of another kb command at the same time", () => {
  test("trashes no note that changed after the undo compared its bytes", () => {
    const { store, other } = setup();
    recordInLedger(store, "s1", { id: "n", change: "created", sha256: sha256(readFileSync(store.find("n")!.path)) });
    // The edit lands after the undo compared the bytes of the note, as the trash reads the note (requireNote).
    const find = store.find.bind(store);
    const race: { error?: unknown; done?: boolean } = {};
    store.find = (id) => {
      if (!race.done && new Error().stack?.includes("requireNote")) {
        race.done = true;
        try {
          updateNote(other, { id: "n", body: EDIT }, { scope: null, head: null });
        } catch (error) {
          race.error = error;
        }
      }
      return find(id);
    };
    const undo = undoRecovery(store, "s1");
    expect(race.done).toBe(true);
    if (race.error) {
      expect(String(race.error)).toContain("holds the store");
      expect(undo.trashed).toEqual(["n"]);
    } else {
      // The edit is newer than the recovery's write, so the undo must keep the note.
      expect(store.find("n")!.trashed).toBe(false);
      expect(store.find("n")!.body).toBe(EDIT);
    }
  });
});

describe("a check that another kb command overtakes", () => {
  test("kb verify refuses a note that an automatic write changed after kb read it, and keeps its mark", () => {
    const { store, other } = setup();
    putNote(store, { id: "n", scope: "global", kind: "convention", body: "the old body" });
    beforeLock(store, () => updateNote(other, { id: "n", body: EDIT }, { scope: null, head: null }, undefined, undefined, { auto: { by: "s9" } }));
    expect(() => verifyNotes(store, find(store), { head: null, root: null }, undefined)).toThrow("changed while kb verified it");
    const note = store.find("n")!;
    expect(note.body).toBe(EDIT);
    expect(note.unconfirmed).toBe(true);
  });

  const head = (name: string, write: (store: Store, repo: RepoInfo) => unknown) =>
    test(`${name} saves the commit that was out when it hashed the anchors`, () => {
      const { store } = setup();
      const { root, commit, first } = anchoredRepo();
      putNote(store, { id: "n", scope: SCOPE, kind: "convention", body: "the old body", anchors: ["src/a.ts"] });
      // A commit lands after kb read HEAD for the command, and one more after it hashed the files.
      let next = "";
      const notes = store.notes.bind(store);
      let once = false;
      store.notes = (...args) => {
        if (!once) {
          once = true;
          commit();
        }
        return notes(...args);
      };
      beforeLock(store, () => (next = commit()));
      write(store, { scope: SCOPE, root, head: first });
      const note = store.find("n")!;
      expect(note.verified_at_commit).toBe(next);
      expect(note.anchor_hashes).toEqual(checkedHashes(["src/a.ts"], root, next));
    });
  head("kb verify", (store, repo) => verifyNotes(store, find(store), repo, undefined));
  head("kb add of an update", (store, repo) => updateNote(store, { id: "n", body: "the new body" }, repo));

  // With a checkout and no `--as-of`, kb reads HEAD for the update. Only the repo of the note may take that commit.
  test("kb add of an update takes the commit of its own repo and never the commit of another one", () => {
    const { store } = setup();
    const { root } = anchoredRepo();
    putNote(store, { id: "n", scope: SCOPE, kind: "convention", body: "the old body", anchors: ["src/a.ts"], verified_at_commit: "abc1234" });
    updateNote(store, { id: "n", body: "a body from another repo" }, { scope: "example.com/team/other", root, head: "abc9999" });
    expect(store.find("n")).toMatchObject({ body: "a body from another repo", verified_at_commit: "abc1234" });
    updateNote(store, { id: "n", body: "a body from its own repo" }, { scope: SCOPE, root, head: "abc9999" });
    expect(store.find("n")!.verified_at_commit).toBe(headOf(root)!);
  });
});

describe("a verdict and a new note while another kb command holds the lock", () => {
  test("kb verdict helped records nothing when it cannot get the lock", () => {
    const { store, other } = setup();
    store.gitLockWaitMs = 50;
    other.withGitLock(() => {
      expect(() => recordVerdict(store, "helped", ["n"], undefined)).toThrow("holds the store");
      return true;
    });
    expect(readLog(store).filter((event) => event.ev === "verdict")).toEqual([]);
    expect(store.find("n")!.unconfirmed).toBe(true);
  });

  test("kb add commits its new note itself, and no sync takes it", () => {
    const { store, other } = setup();
    // A sync of another process commits every change in the store, just after the write.
    const writeNote = store.writeNote.bind(store);
    store.writeNote = (...args) => {
      const path = writeNote(...args);
      other.commit("kb: sync", { all: true });
      return path;
    };
    const { path: _path, trashed: _trashed, ...note } = store.find("n")!;
    const path = createNote(store, { ...note, id: "m", title: "Another note" });
    expect(sh(store.home, "git", "log", "--format=%s", "--", path.slice(store.home.length + 1))).toBe("kb: add m");
  });
});

describe("an Apply whose anchor hashes are out of date when it takes the lock", () => {
  test("lets the lock go to hash the anchors again, and applies with the new hashes", () => {
    const { store, other } = setup();
    const root = tempRepo();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, ".gitattributes"), "*.ts filter=probe\n");
    sh(root, "git", "add", "-A");
    sh(root, "git", "commit", "-q", "-m", "one");
    const first = sh(root, "git", "rev-parse", "HEAD");
    writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
    sh(root, "git", "commit", "-q", "-am", "two");
    const second = sh(root, "git", "rev-parse", "HEAD");
    // The filter runs while kb hashes an anchor, and logs whether the store's lock is taken.
    const log = join(tempDir(), "hashes.log");
    sh(root, "git", "config", "filter.probe.smudge", `if [ -e '${store.statePath("git-lock")}' ]; then echo held; else echo free; fi >> '${log}'; cat`);
    putNote(store, { id: "r", scope: SCOPE, kind: "convention", body: "the old body of r", anchors: ["src/a.ts"] });
    const items = [{ id: "r", action: "rewrite", why: "x", body: "the new body of r" }];
    proposeAudit(store, { items }, { scope: SCOPE, root, head: first } as unknown as RepoInfo);
    // Just before the Apply takes the lock, another session proposes again at the next commit.
    const withGitLock = store.withGitLock.bind(store);
    let raced = false;
    store.withGitLock = (fn) => {
      if (!raced) {
        raced = true;
        proposeAudit(other, { items }, { scope: SCOPE, root, head: second } as unknown as RepoInfo);
      }
      return withGitLock(fn);
    };
    applyAudit(store, SCOPE, { picks: [{ id: "r", action: "rewrite" }] });
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, "utf8").trim().split("\n")).not.toContain("held");
    const note = store.find("r")!;
    expect(note.body).toBe("the new body of r");
    expect(note.verified_at_commit).toBe(second);
    expect(note.anchor_hashes).toEqual(checkedHashes(["src/a.ts"], root, second));
  });
});
