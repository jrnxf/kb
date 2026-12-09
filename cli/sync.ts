// Sync between machines through the store's git remote. Never blocks a session.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { idsWithHistory, rollUp } from "./log.ts";
import { type Note, parseNote, serializeNote } from "./note.ts";
import { clearStaleCache } from "./stale.ts";
import { type Store, gitEnv, userHome, withLock, writeAtomic } from "./store.ts";

export interface SyncResult {
  status: "ok" | "no-remote" | "busy" | "conflict" | "error";
  detail: string;
  /** The notes that two machines changed, which this sync merged. */
  merged?: MergedNote[];
  /** The notes that one machine deleted and the other changed, which this sync put in the trash. */
  deleted?: string[];
  /** The notes that two machines changed in ways that do not overlap, which this sync merged into one note. */
  combined?: string[];
  /** The files that two machines changed, which kb could not merge. */
  files?: string[];
}

/** A note that two machines changed. kb kept the copy verified last and put the other in the trash. */
export interface MergedNote {
  id: string;
  /** The id of the other copy, in the trash. */
  copy: string;
  /** Where the copy that kb kept came from. */
  kept: "this machine" | "the remote";
}

/** A sync that did not finish is a failure for a script: `kb sync` exits with 1. */
export const syncFailed = (result: SyncResult) => result.status === "conflict" || result.status === "error";

/** A sync can run several git calls of 30 seconds each, so a live holder keeps its lock a long time. */
const LOCK_STALE_MS = 600_000;

function run(store: Store, ...args: string[]): { ok: boolean; out: string; err: string } {
  const env = {
    ...gitEnv(),
    GIT_TERMINAL_PROMPT: "0", // never wait for a password
    GIT_EDITOR: "true", // a rebase that continues keeps the message of its commit
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
  };
  try {
    const r = Bun.spawnSync(["git", "-C", store.home, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env, timeout: 30_000 });
    return { ok: r.exitCode === 0, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
  } catch (error) {
    return { ok: false, out: "", err: String(error) };
  }
}

function mtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function touch(path: string): void {
  try {
    writeFileSync(path, "", { flag: "a" });
    const now = new Date();
    utimesSync(path, now, now);
  } catch {
    // a missing stamp only means one extra sync
  }
}

/**
 * Commit, rebase on the remote copy, push. On a conflict, keep local state and record one line.
 * The commit takes the roll-up of this machine's log, which is due once per day.
 */
export function syncNow(store: Store, now: Date = new Date()): SyncResult {
  if (!store.hasRemote()) {
    // A store with git and no remote keeps its history on this machine: commit, and push nowhere.
    if (store.isGitRepo()) {
      store.ensure();
      rollUp(store, now);
      store.commit("kb: sync", { all: true });
    }
    return { status: "no-remote", detail: store.isGitRepo() ? "the store has no git remote, so its commits stay on this machine" : "the store has no git remote" };
  }
  // A fresh clone of an empty remote has no layout yet. Sync is a write, so create it.
  store.ensure();

  try {
    const result = withLock(store.statePath("sync-lock"), () => syncLocked(store, now), { waitMs: 0, staleMs: LOCK_STALE_MS });
    return result ?? { status: "busy", detail: "another sync is in progress" };
  } catch (error) {
    return { status: "error", detail: `kb cannot lock the store: ${(error as Error).message}` };
  }
}

function syncLocked(store: Store, now: Date): SyncResult {
  try {
    rollUp(store, now);
    store.commit("kb: sync", { all: true });
    const merged: MergedNote[] = [];
    const deleted: string[] = [];
    const combined: string[] = [];
    const fail = (status: "conflict" | "error", detail: string): SyncResult => {
      writeFileSync(store.syncErrorPath(), `${detail}\n`);
      return { status, detail };
    };

    const remote = run(store, "remote").out.split("\n")[0]!;
    const fetch = run(store, "fetch", "-q", remote);
    if (!fetch.ok) return fail("error", `the remote ${remote} did not answer. Check the network, then run \`kb sync\`.`);
    const branch = run(store, "branch", "--show-current").out;
    if (!branch) return fail("error", `the store is not on a branch. Run \`git -C ${short(store)} switch main\`, then \`kb sync\`.`);

    const hasLocal = run(store, "rev-parse", "-q", "--verify", "HEAD").ok;
    const hasRemoteBranch = run(store, "rev-parse", "-q", "--verify", `${remote}/${branch}`).ok;
    if (hasRemoteBranch && hasLocal) {
      // A write that commits while the rebase runs would break it, so the two take turns.
      const rebase = store.withGitLock(() => rebaseOnto(store, `${remote}/${branch}`, now));
      // A write that holds the lock for a long time is not a conflict: nothing is wrong, and the next sync tries again.
      if (!rebase) return { status: "busy", detail: "a write holds the store's git lock" };
      if ("blocked" in rebase) return fail("error", `a file is at ${short(store)}/${rebase.blocked}, on this machine or on the remote, where this sync must write a note. Move it away there, then run \`kb sync\`.`);
      if ("error" in rebase) return fail("error", rebase.error);
      if ("files" in rebase) {
        const result = fail("conflict", conflictDetail(store, remote, branch, rebase.files));
        return { ...result, files: rebase.files };
      }
      merged.push(...rebase.merged);
      deleted.push(...rebase.deleted);
      combined.push(...rebase.combined);
    } else if (hasRemoteBranch) {
      return fail("error", `the store has no commit yet but the remote has. Move ${short(store)} away, clone the remote to it, then run \`kb sync\`.`);
    }
    if (hasLocal) {
      const push = run(store, "push", "-q", "-u", remote, "HEAD");
      if (!push.ok) return fail("error", `the push was refused. Run \`git -C ${short(store)} push\` to see why, then \`kb sync\`.`);
    }

    store.clearSyncError();
    // Notes may have arrived from another machine, so rebuild the generated files.
    store.writeIndex();
    clearStaleCache(store);
    const lines = [...merged.map((m) => mergedLine(m.id, m.copy, m.kept)), ...deleted.map(deletedLine), ...combined.map(combinedLine)];
    return {
      status: "ok",
      detail: lines.length > 0 ? `the store matches the remote. ${lines.join(" ")}` : "the store matches the remote",
      ...(merged.length > 0 ? { merged } : {}),
      ...(deleted.length > 0 ? { deleted } : {}),
      ...(combined.length > 0 ? { combined } : {}),
    };
  } finally {
    touch(store.statePath("sync-last"));
  }
}

/** The store's folder as the user types it, with ~ for the home folder. */
function short(store: Store): string {
  const home = userHome();
  return store.home.startsWith(`${home}/`) ? `~${store.home.slice(home.length)}` : store.home;
}

function conflictDetail(store: Store, remote: string, branch: string, files: string[]): string {
  const what = files.length > 0 ? `two machines changed ${files.join(", ")}, and kb cannot merge ${files.length === 1 ? "it" : "them"}.` : `the rebase on ${remote}/${branch} stopped, and git named no file.`;
  return [
    `${what} This store keeps its own copy and does not sync.`,
    `To fix it: run \`git -C ${short(store)} rebase ${remote}/${branch}\`, edit each file that git names to keep what is right, run \`git -C ${short(store)} add <file>\` for it, run \`git -C ${short(store)} rebase --continue\`, then \`kb sync\`.`,
    `To take the remote copy and drop this store's changes: \`git -C ${short(store)} reset --hard ${remote}/${branch}\`.`,
  ].join(" ");
}

/** The line for a note that a sync merged. It names the copy in the trash, which stays there until someone acts. */
const mergedLine = (id: string, copy: string, kept?: MergedNote["kept"]) =>
  `Two machines changed ${id}: kb kept the copy verified last${kept ? ` (from ${kept})` : ""} and put the other in the trash as ${copy}. Compare them with \`kb show ${id}\` and \`kb show ${copy}\`, then bring what the copy adds into ${id} and \`kb delete ${copy}\`.`;

const combinedLine = (id: string) => `Two machines changed ${id} in ways that do not overlap: kb merged both changes of ${id} into one note.`;

const deletedLine = (id: string) => `One machine deleted ${id} and the other changed it: it is in the trash with the change. \`kb restore ${id}\` brings it back.`;

/**
 * A line for each conflict copy in the trash: the session start shows them. The copy is a note
 * that syncs, so both machines see it. Only the files whose name ends in -conflict are read.
 */
export function mergedNotices(store: Store): string[] {
  const lines: string[] = [];
  for (const path of store.walk(join(store.home, "trash"))) {
    if (!CONFLICT_FILE.test(path)) continue;
    try {
      const note = parseNote(readFileSync(path, "utf8"));
      if (note.conflict_of) lines.push(`kb sync merged a note. ${mergedLine(note.conflict_of, note.id)}`);
    } catch {
      // a file that does not parse is no notice
    }
  }
  return lines.sort();
}

/** The name of a conflict copy: `<id>-conflict`, or `<id>-conflict-2` when that id is taken. */
const CONFLICT_FILE = /-conflict(-\d+)?\.md$/;

/** What kb does with one file of the conflict. */
interface Plan {
  /** The path, from the store, that a merged note takes: the file itself, or the other side of a move. */
  keptPath: string;
  kept: Note;
  /** The note that lost: it goes to the trash as a copy. Null when only one side changed the note. */
  other: Note | null;
  /** A path to remove, when the note moved. */
  remove?: string;
  localWins: boolean;
  /** One side deleted the note and the other changed it. */
  deleted?: true;
  /** Both sides changed the note, in ways that do not overlap, and `kept` holds both changes. */
  combined?: true;
}

/**
 * Rebase on the remote copy. When two machines changed the same note, both copies are kept: the one
 * verified last stays, and the other goes to the trash under a new id, so nothing is lost and the
 * sync goes on. A conflict in any other file stops the rebase: the store is as it was, and `files`
 * names what conflicts. Several local commits that changed one note conflict once for each, so on
 * the first conflict they replay as one commit, and the note gets one decision and one copy.
 */
/** What a finished rebase did to the notes that two machines changed. */
interface Done {
  merged: MergedNote[];
  deleted: string[];
  combined: string[];
}

type Rebased = Done | { files: string[] } | { blocked: string } | { error: string };

function rebaseOnto(store: Store, upstream: string, now: Date): Rebased {
  const before = run(store, "rev-parse", "HEAD").out;
  const base = run(store, "merge-base", "HEAD", upstream).out;
  const moves = base ? deletedAndMoved(store, base, before, upstream) : [];
  // A move to the trash takes only an empty place, here and on the remote. A file that git has counts
  // too: the sync commits every stray file before it comes here. Looked at before anything changes.
  const held = moves.map(counterpart).find((path) => existsSync(join(store.home, path)) || run(store, "cat-file", "-e", `${upstream}:${path}`).ok);
  if (held) return { blocked: held };
  let squashed = false;
  // The files that the resolver wrote where there was none. A failed sync must leave none behind.
  const made: string[] = [];
  const removeMade = () => {
    for (const path of made) if (occupied(store, path)) rmSync(join(store.home, path), { force: true });
  };
  const undo = () => {
    run(store, "rebase", "--abort");
    // The squash is the one change to undo: it left the tree as it was.
    if (squashed) run(store, "reset", "-q", "--soft", before);
    removeMade();
  };
  // A delete and a move to another scope can replay with no conflict, and the note is then live
  // again under the new scope. The delete stays: the note goes to the trash, in a commit of its own.
  const finish = (done: Done): Rebased => {
    const live = moves.flatMap((path) => {
      const note = readNote(join(store.home, path));
      return note ? [{ path, note }] : [];
    });
    if (live.length === 0) return done;
    const paths = live.flatMap(({ path }) => [path, counterpart(path)]);
    const ids = live.map(({ note }) => note.id);
    const moved =
      live.every(({ path, note }) => "copy" in (apply(store, deletePlan(path, note, now, false), now, new Set(), made) ?? {})) &&
      run(store, ...identity(store), "commit", "-q", "-m", deletedSubject(ids), "--", ...paths).ok;
    if (moved) return { ...done, deleted: [...done.deleted, ...ids] };
    // A live note must not reach the remote: take the rebase back.
    run(store, "reset", "-q", "--", ...paths);
    run(store, "checkout", "-q", "--", ...live.map(({ path }) => path));
    removeMade();
    if (!run(store, "reset", "-q", "--keep", before).ok) return { error: `kb could not commit the trash move, and could not take the rebase back. Run \`git -C ${short(store)} reset --keep ${before}\`, then \`kb sync\`.` };
    // No rebase by hand here: it would move the merge base past the delete, and the note would stay active.
    return { error: "kb could not commit the trash move. Run `kb sync` again." };
  };
  // The rebase replays one commit at a time, and can find a rename in one that a later commit
  // hides. As one commit, only the two ends are left, and the check below reads them.
  const harms = base ? renameCheck(store, base, upstream) : () => false;
  const commits = run(store, "rev-list", `${upstream}..${before}`).out.split("\n").filter(Boolean);
  if (commits.length > 1 && commits.some((commit) => harms(`${commit}^`, commit))) {
    if (!squash(store, upstream)) return { files: [] };
    squashed = true;
  }
  // Without renames, a move shows as a removed and an added file, which planFile reads too.
  const renames = harms(base, "HEAD") ? ["-X", "no-renames"] : [];
  for (;;) {
    const step = run(store, "rebase", "-q", "--autostash", ...renames, upstream);
    if (step.ok) return finish({ merged: [], deleted: [], combined: [] });
    const files = run(store, "diff", "--name-only", "--diff-filter=U").out.split("\n").filter(Boolean);
    if (files.length === 0) {
      undo();
      return { files };
    }
    if (!squashed && commits.length > 1) {
      run(store, "rebase", "--abort");
      if (!squash(store, upstream)) return { files };
      squashed = true;
      continue;
    }
    // Plan every file first, so a file that kb cannot merge leaves no copy behind.
    const taken = takenIds(store);
    const plans = files.map((file) => planFile(store, file, now, taken));
    if (plans.some((plan) => plan === null)) {
      undo();
      return { files };
    }
    const merged: MergedNote[] = [];
    const deleted: string[] = [];
    const combined: string[] = [];
    for (const plan of plans as Plan[]) {
      const applied = apply(store, plan, now, taken, made);
      if (!applied || "blocked" in applied) {
        undo();
        return applied ?? { files };
      }
      const { copy } = applied;
      if (copy) merged.push({ id: plan.kept.id, copy, kept: plan.localWins ? "this machine" : "the remote" });
      if (plan.deleted) deleted.push(plan.kept.id);
      if (plan.combined) combined.push(plan.kept.id);
    }
    if (!run(store, "rebase", "--continue").ok) {
      undo();
      return { files: [] };
    }
    // The one local commit is the replayed one now (several were squashed). Its message says what the sync did.
    if (deleted.length + combined.length > 0) saySync(store, deleted, combined);
    return finish({ merged, deleted, combined });
  }
}

/**
 * A check for one step of this side's history, against all that the upstream changed. True when git
 * reads a note that one side removed, and another note that it added, as one renamed file, and the
 * other side changed the removed note: a rebase would write that change into the other note. A note
 * keeps its id, and so its file name, wherever it moves. With no such harm, renames stay on, as
 * they merge a change into a note that moved.
 */
function renameCheck(store: Store, base: string, upstream: string): (from: string, to: string) => boolean {
  const paths = (from: string, to: string, ...options: string[]) => run(store, "diff", "-z", ...options, from, to, "--", "notes", "trash").out.split("\0").filter(Boolean);
  const changed = (from: string, to: string) => paths(from, to, "--name-only", "--no-renames");
  // The old paths of the files that git pairs with a file of another name.
  const renamedToAnother = (from: string, to: string) => {
    // Three fields for each rename: the score, the old path and the new one.
    // -l7000 is the limit of the rebase's own merge. A diff stops at 1000 and would miss renames that the rebase finds.
    const fields = paths(from, to, "--name-status", "--find-renames", "-l7000", "--diff-filter=R");
    return fields.filter((path, i) => i % 3 === 1 && basename(path) !== basename(fields[i + 1]!));
  };
  const theirs = renamedToAnother(base, upstream);
  const touched = new Set(changed(base, upstream));
  return (from, to) => renamedToAnother(from, to).some((path) => touched.has(path)) || (theirs.length > 0 && changed(from, to).some((path) => theirs.includes(path)));
}

/**
 * The new places of the notes that one side deleted from notes/ while the other moved them to
 * another scope. Read from the three trees, so no rename that git finds or misses changes it.
 */
function deletedAndMoved(store: Store, base: string, local: string, upstream: string): string[] {
  const files = (rev: string) => new Set(run(store, "ls-tree", "-r", "-z", "--name-only", rev, "--", "notes", "trash").out.split("\0").filter(Boolean));
  const read = (rev: string, path: string): Note | null => {
    try {
      return parseNote(`${run(store, "show", `${rev}:${path}`).out}\n`);
    } catch {
      return null;
    }
  };
  const [was, here, there] = [files(base), files(local), files(upstream)];
  // A note that both sides lack at its old path: one deleted it, or each moved it somewhere.
  const gone = [...was].filter((path) => path.startsWith("notes/") && !here.has(path) && !there.has(path));
  return gone.flatMap((old) => {
    const note = read(base, old);
    if (!note) return [];
    const find = (rev: string, paths: Set<string>) => [...paths].filter((path) => basename(path) === basename(old) && read(rev, path)?.created === note.created);
    const [mine, theirs] = [find(local, here), find(upstream, there)];
    // The side with no copy at all deleted it. The other moved it when its copy is active.
    const moved = mine.length === 0 ? theirs : theirs.length === 0 ? mine : [];
    return moved.filter((path) => path.startsWith("notes/")).slice(0, 1);
  });
}

/** The plan for a deleted note that the other side changed: it goes from `path` in notes/ to the trash, marked. */
const deletePlan = (path: string, note: Note, now: Date, localWins: boolean): Plan => ({
  keptPath: counterpart(path),
  kept: { ...note, trashed_at: isoNow(now), deleted_with_edit: true },
  other: null,
  remove: path,
  localWins,
  deleted: true,
});

/** The subject of a sync commit that put notes in the trash with a change, or merged the changes of two machines. */
const syncSubject = (deleted: string[], combined: string[]) => {
  const parts = [
    ...(deleted.length > 0 ? [`${deleted.join(" ")} deleted on one machine and changed on the other, so in the trash with the change`] : []),
    ...(combined.length > 0 ? [`merged both changes of ${combined.join(" ")}`] : []),
  ];
  return `kb: sync: ${parts.join(", and ")}`;
};

const deletedSubject = (ids: string[]) => syncSubject(ids, []);

/** Put what happened to the notes first in the message of the last commit. */
function saySync(store: Store, deleted: string[], combined: string[]): void {
  const before = run(store, "log", "-1", "--format=%B").out;
  run(store, ...identity(store), "commit", "--amend", "--only", "-q", "-m", syncSubject(deleted, combined), "-m", before);
}

/** A machine with no git identity still keeps its history. */
const identity = (store: Store) => (run(store, "config", "user.email").out ? [] : ["-c", "user.name=kb", "-c", "user.email=kb@localhost"]);

/** Put the local commits that the remote lacks into one commit. False when git refuses, and then the history stays. */
function squash(store: Store, upstream: string): boolean {
  const base = run(store, "merge-base", "HEAD", upstream).out;
  const head = run(store, "rev-parse", "HEAD").out;
  if (!base || !run(store, "reset", "-q", "--soft", base).ok) return false;
  // The commits can undo each other. Then there is nothing to commit, and that is no failure.
  if (run(store, "diff", "--cached", "--quiet").ok) return true;
  if (run(store, ...identity(store), "commit", "-q", "-m", "kb: sync").ok) return true;
  run(store, "reset", "-q", "--soft", head);
  return false;
}

/** Every id that a copy must not take: a note in any scope, active or in the trash, and any id with a history. */
function takenIds(store: Store): Set<string> {
  return new Set([...store.notes(), ...store.notes({ trashed: true })].map((n) => n.id).concat([...idsWithHistory(store)]));
}

/** A copy of a note in the conflict: stage 1 is the base, 2 the remote side of a rebase, 3 this machine's. Null when the stage is missing or no note. */
function stage(store: Store, n: 1 | 2 | 3, file: string): Note | null {
  const shown = run(store, "show", `:${n}:${file}`);
  if (!shown.ok) return null;
  try {
    return parseNote(`${shown.out}\n`);
  } catch {
    return null;
  }
}

/**
 * The note that both sides of a conflict started from. Git has it as stage 1, unless it did not pair
 * a move to or from the trash with the file (one side rewrote most of the note). Then the base is the
 * note in its other place, in the commit before the one that the rebase replays.
 */
function baseOf(store: Store, file: string): Note | null {
  const staged = stage(store, 1, file);
  if (staged) return staged;
  const shown = run(store, "show", `REBASE_HEAD^:${counterpart(file)}`);
  if (!shown.ok) return null;
  try {
    return parseNote(`${shown.out}\n`);
  } catch {
    return null;
  }
}

/** The note without the fields that belong to its place in the trash: its time there and the mark of a synced delete. */
const outOfTrash = (note: Note): Note => {
  const { trashed_at: _at, deleted_with_edit: _mark, ...rest } = note;
  return rest;
};

/** A note that stays in the trash keeps the mark of a synced delete, and its time there, whichever copy wins. */
const keepMark = (kept: Note, ...sides: Note[]): Note => {
  // Of two marked sides, the later time: it must not depend on which machine looks.
  const marked = sides.filter((side) => side.deleted_with_edit).sort((a, b) => (b.trashed_at ?? "").localeCompare(a.trashed_at ?? ""))[0];
  return marked ? { ...kept, trashed_at: marked.trashed_at, deleted_with_edit: true } : kept;
};

/** A value as text, with the keys of every object in order: two values with the same content give the same text. */
const canon = (value: unknown): string =>
  JSON.stringify(value, (_key, each) => (each !== null && typeof each === "object" && !Array.isArray(each) ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => a.localeCompare(b))) : each)) ?? "";

/** What a note says: every field except those that a check, a confirmation or the trash writes. */
const wording = (note: Record<string, unknown>): string => {
  const { unconfirmed: _u, unconfirmed_by: _b, last_verified: _l, verified_at_commit: _c, anchor_hashes: _h, trashed_at: _t, deleted_with_edit: _d, conflict_of: _o, ...rest } = note;
  return canon(rest);
};

/** The fields that one check of a note writes together: a later check replaces all of them. */
const CHECK_FIELDS = ["last_verified", "verified_at_commit", "anchor_hashes"] as const;

/**
 * Merge two changes of a note against the note they both started from. A field that one side
 * changed takes that side's value. Where both changed the check fields, the later check wins, all
 * of them together. Where both changed `trashed_at`, the later time wins: the note stays in the trash
 * longer, and a note that one machine trashed late is not cleared early. The body is merged as
 * text. Null when both changed one field to two values that no rule settles, or both changed one
 * place of the body: then the caller keeps both copies. The result never depends on which side is
 * the remote, because both machines must write the same file.
 */
function mergeNotes(base: Note, one: Note, two: Note): Note | null {
  const [first, second] = canon(one) <= canon(two) ? [one, two] : [two, one];
  const [was, x, y] = [base, first, second] as unknown as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
  const result: Record<string, unknown> = {};
  // The later of two times. A missing time is the earliest.
  const later = (p: unknown, q: unknown) => ((typeof p === "string" ? p : "") >= (typeof q === "string" ? q : "") ? p : q);
  // The value of a field that one side changed, or that both changed to one value. Not found when both differ.
  const settled = (key: string): { value: unknown } | null => {
    if (canon(x[key]) === canon(y[key]) || canon(y[key]) === canon(was[key])) return { value: x[key] };
    if (canon(x[key]) === canon(was[key])) return { value: y[key] };
    return null;
  };
  for (const key of new Set([...Object.keys(was), ...Object.keys(x), ...Object.keys(y)])) {
    if (key === "body" || (CHECK_FIELDS as readonly string[]).includes(key)) continue;
    const one = settled(key);
    if (one) result[key] = one.value;
    else if (key === "trashed_at") result[key] = later(x[key], y[key]);
    else return null;
  }
  // The check fields move as one: the later last_verified brings its commit and its hashes.
  const check = (note: Record<string, unknown>) => canon(CHECK_FIELDS.map((key) => note[key]));
  let checked: Record<string, unknown> | null = null;
  if (check(x) === check(y) || check(y) === check(was)) checked = x;
  else if (check(x) === check(was)) checked = y;
  else if (x.last_verified !== y.last_verified) checked = later(x.last_verified, y.last_verified) === x.last_verified ? x : y;
  if (!checked) return null;
  for (const key of CHECK_FIELDS) result[key] = checked[key];
  const text = settleBody(base.body, first.body, second.body);
  if (text === null) return null;
  result.body = text;
  // One machine confirmed the note, and the other changed what it says. Nobody read that change, so the note stays unconfirmed.
  if (was.unconfirmed && !result.unconfirmed) {
    const unread = [x, y].find((side) => side.unconfirmed && wording(side) !== wording(was));
    if (unread) {
      result.unconfirmed = true;
      result.unconfirmed_by = unread.unconfirmed_by;
    }
  }
  // A hash is only for an anchor that the note has.
  const hashes = result.anchor_hashes as Record<string, string> | undefined;
  if (hashes) result.anchor_hashes = Object.fromEntries(Object.entries(hashes).filter(([path]) => (result.anchors as string[]).includes(path)));
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined)) as unknown as Note;
}

/** The merge of two changes of a text, line by line. Null when both changed one place. */
function settleBody(base: string, one: string, two: string): string | null {
  if (one === two || two === base) return one;
  if (one === base) return two;
  const dir = mkdtempSync(join(tmpdir(), "kb-merge-"));
  try {
    const paths = [one, base, two].map((text, i) => {
      const path = join(dir, String(i));
      writeFileSync(path, `${text}\n`);
      return path;
    });
    const merge = Bun.spawnSync(["git", "merge-file", "-p", ...paths], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: gitEnv(), timeout: 30_000 });
    return merge.exitCode === 0 ? merge.stdout.toString().trim() : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What a note says, without where it is: a move to or from the trash or to another scope changes only that. */
const content = (note: Note) => JSON.stringify({ ...outOfTrash(note), scope: "" });

const isoNow = (now: Date) => now.toISOString().replace(/\.\d{3}Z$/, "Z");

/** The path of a note's other place: notes/ for trash/, and trash/ for notes/. */
const counterpart = (file: string) => (file.startsWith("notes/") ? `trash/${file.slice(6)}` : `notes/${file.slice(6)}`);

/**
 * Decide one note that both sides changed. Null for any file that is no note, so the caller can
 * stop before it writes anything. Git reports a note that one side moved (to or from the trash, or
 * to another scope) as modify/delete when the moved file is too unlike the old one (it was
 * rewritten there). Then the new place is in the index, and the note goes there, with the change.
 * A note that one side removed from notes/ and that is in no other place was deleted: the delete
 * stays, and the note goes to the trash with the change.
 */
function planFile(store: Store, file: string, now: Date, taken: Set<string>): Plan | null {
  if (!/^(notes|trash)\/.+\.md$/.test(file)) return null;
  const remote = stage(store, 2, file);
  const local = stage(store, 3, file);
  // The copy verified last wins. On a tie the remote copy stays, as every other machine has it.
  const decide = (r: Note, l: Note): Pick<Plan, "kept" | "other" | "localWins"> => {
    const localWins = l.last_verified > r.last_verified;
    return { kept: localWins ? l : r, other: localWins ? r : l, localWins };
  };
  if (remote && local) {
    if (remote.id !== local.id) return null;
    // Both changed the note, and git could not tell where one change ends. The base says what each side changed.
    const base = baseOf(store, file);
    const both = base && mergeNotes(base, remote, local);
    if (both) return { keptPath: file, kept: file.startsWith("trash/") ? both : outOfTrash(both), other: null, localWins: false, combined: true };
    const winner = decide(remote, local);
    return { keptPath: file, ...winner, kept: file.startsWith("trash/") ? keepMark(winner.kept, remote, local) : outOfTrash(winner.kept) };
  }
  const present = remote ?? local;
  if (!present) return null;
  // One side removed the file. Where did the note go?
  const { path: moved, note: movedNote } = movedTo(store, file, present);
  const base = stage(store, 1, file);
  if (!movedNote) {
    const kept: Plan = { keptPath: file, kept: file.startsWith("trash/") ? present : outOfTrash(present), other: null, localWins: remote === null };
    // A file in the trash stays there. So does a note that one side restored while the other cleared
    // the trash: its base is the copy in the trash, and the delete was not of an active note.
    if (!file.startsWith("notes/") || base?.trashed_at || run(store, "cat-file", "-e", `:${moved}`).ok) return kept;
    return deletePlan(file, present, now, kept.localWins);
  }
  if (movedNote.id !== present.id) return null;
  const at = movedNote.trashed_at ?? isoNow(now);
  const place = (note: Note): Note => ({ ...(moved.startsWith("trash/") ? keepMark({ ...note, trashed_at: at }, movedNote) : outOfTrash(note)), scope: movedNote.scope });
  // Only the move: the note takes the change.
  if (base && content(base) === content(movedNote)) return { keptPath: moved, kept: place(present), other: null, remove: file, localWins: remote === null };
  // Both changed it: the mover is the remote side when the remote removed the file.
  const [r, l] = remote === null ? [movedNote, present] : [present, movedNote];
  const winner = decide(r, l);
  return { keptPath: moved, kept: place(winner.kept), other: winner.other && { ...winner.other, scope: movedNote.scope }, remove: file, localWins: winner.localWins };
}

/**
 * The place of the note of `file` after the other side removed that file: notes/ or trash/ of the
 * same scope, or the folder of another scope. With no note in any, `note` is null and `path` is the
 * other place in the same scope. A note keeps its id and its time of creation when it moves.
 */
function movedTo(store: Store, file: string, present: Note): { path: string; note: Note | null } {
  const other = counterpart(file);
  const at = (path: string) => (run(store, "cat-file", "-e", `:${path}`).ok ? readNote(join(store.home, path)) : null);
  const near = at(other);
  if (near) return { path: other, note: near };
  const named = run(store, "ls-files", "-z", "--", `:(glob)notes/**/${basename(file)}`, `:(glob)trash/**/${basename(file)}`).out.split("\0");
  for (const path of named.filter((path) => path && path !== file)) {
    const note = at(path);
    if (note && note.id === present.id && note.created === present.created) return { path, note };
  }
  return { path: other, note: null };
}

function readNote(path: string): Note | null {
  try {
    return parseNote(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** True when a file is at `path` and git does not have it: that file may be the only copy of its text. */
const occupied = (store: Store, path: string) => existsSync(join(store.home, path)) && !run(store, "ls-files", "--error-unmatch", "--", `:(literal)${path}`).ok;

/**
 * Write what the plan says, and stage it. `copy` is the id of the copy in the trash, or "" when the
 * plan made none. `blocked` is a place where a file would be written over: then nothing is written.
 * Null when git refuses. Each file that is new goes into `made`.
 */
function apply(store: Store, plan: Plan, now: Date, taken: Set<string>, made: string[]): { copy: string } | { blocked: string } | null {
  let copy = "";
  const writes: [string, Note][] = [[plan.keptPath, plan.kept]];
  if (plan.other) {
    copy = `${plan.kept.id}-conflict`;
    for (let n = 2; taken.has(copy); n++) copy = `${plan.kept.id}-conflict-${n}`;
    taken.add(copy);
    const copyPath = relative(store.home, store.notePath({ scope: plan.other.scope, id: copy }, true));
    writes.push([copyPath, { ...outOfTrash(plan.other), id: copy, conflict_of: plan.kept.id, trashed_at: isoNow(now) }]);
  }
  // The first write is the note itself, whose file can be there. A copy takes a new name.
  const blocked = writes.map(([path]) => path).find((path, i) => (i === 0 ? occupied(store, path) : existsSync(join(store.home, path))));
  if (blocked) return { blocked };
  for (const [path, note] of writes) {
    const full = join(store.home, path);
    if (!existsSync(full)) made.push(path);
    writeAtomic(full, serializeNote(note));
    // The rebase commits the file. Tracking it keeps a later commit from missing it.
    store.track(full);
  }
  if (plan.remove) {
    store.track(join(store.home, plan.remove));
    if (!run(store, "rm", "-q", "--cached", "--", plan.remove).ok) return null;
    rmSync(join(store.home, plan.remove), { force: true });
  }
  return run(store, "add", "--", ...writes.map(([path]) => path)).ok ? { copy } : null;
}

/** Set to stop kickSync, so a writer that nobody watches (the audit agent) never pushes the store. */
export const NO_SYNC_ENV = "KB_NO_SYNC";

/**
 * Start a sync in a detached process and return at once.
 * With throttleMs, skip it when the last sync is more recent than that.
 */
export function kickSync(store: Store, throttleMs = 0): boolean {
  try {
    if (process.env[NO_SYNC_ENV]) return false;
    if (!store.exists() || !store.config().sync || !store.hasRemote()) return false;
    const stamp = store.statePath("sync-last");
    if (throttleMs > 0 && Date.now() - mtime(stamp) < throttleMs) return false;
    touch(stamp);
    return detached(store, ["sync", "--quiet"]);
  } catch {
    return false;
  }
}

/** Run a kb command in a detached process and return at once. */
export function detached(store: Store, args: string[]): boolean {
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
      stdio: ["ignore", "ignore", "ignore"],
      env: { ...process.env, KB_HOME: store.home },
      detached: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
