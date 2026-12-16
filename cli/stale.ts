// `kb stale`: notes that may no longer be true. Every check is deterministic. A candidate is a
// reason to look at a note, never a verdict.

import { readFileSync, rmSync } from "node:fs";
import { type AnchorReader, anchorFile, anchorReader, hashChanged, samePath, splitAnchor } from "./anchors.ts";
import { covers } from "./by-path.ts";
import { type LogEvent, NOT_NEEDED_SESSIONS, judgments, lastActivity, loadsSince, logEvent, markRollUpDue } from "./log.ts";
import { neighborCheck } from "./neighbors.ts";
import { resolveRepo } from "./scope.ts";
import { git, type Store, type StoredNote, writeAtomic } from "./store.ts";
import { loadsAtTrigger } from "./trigger.ts";

export { type AnchorReader, anchorReader } from "./anchors.ts";

export const STALE_REASONS = ["anchor-changed", "anchor-missing", "commit-unknown", "judged-wrong", "expired", "decayed", "not-needed", "loud-trigger", "unused-line", "duplicate"] as const;
export type StaleReason = (typeof STALE_REASONS)[number];

/**
 * unused-line: this many session starts on this machine gave the note an index line since its
 * last check, and no session opened it or said it helped. In the log of one Mac (2026-11-19 to
 * 2026-12-16), 90% of the notes that a session ever used were used within 201 index lines.
 */
export const UNUSED_LINE_STARTS = 200;

/**
 * loud-trigger: a trigger loaded the note this many times on this machine since its last check,
 * and no session said it helped. In the same log, 95% of the notes that a session ever said helped
 * after a trigger had that verdict within 41 loads.
 */
export const LOUD_TRIGGER_FIRES = 50;

export interface StaleCandidate {
  id: string;
  title: string;
  scope: string;
  reason: StaleReason;
  detail: string;
  /** For anchor-changed only: the anchors that changed after the last check. An anchor with a hash is here as the note writes it. */
  paths?: string[];
  /** For anchor-changed only: the commit of the last check, and the part of `paths` that the compare with that commit found. */
  commit?: string;
  commitPaths?: string[];
}

export interface StaleResult {
  scope: string | null;
  head: string | null;
  /** Number of distinct notes with a candidate. */
  notes: number;
  candidates: StaleCandidate[];
}

/**
 * The anchors of a note that no longer hold in the checkout at root, with what is gone: the path,
 * or the symbol in the file. It reads files only and runs no git, so a session start can afford it.
 */
export function missingAnchors(note: Pick<StoredNote, "anchors">, root: string, read: AnchorReader = anchorReader()): { anchor: string; detail: string }[] {
  const missing: { anchor: string; detail: string }[] = [];
  for (const anchor of note.anchors) {
    const { path, symbol } = splitAnchor(anchor);
    const full = anchorFile(root, path);
    if (full === null) {
      missing.push({ anchor, detail: `${path} does not exist` });
      continue;
    }
    if (!symbol) continue;
    const text = read(full);
    if (text !== null && !text.includes(symbol)) missing.push({ anchor, detail: `${symbol} is no longer in ${path}` });
  }
  return missing;
}

/**
 * The files that differ between a commit and HEAD. null when the clone does not have the commit.
 * The compare is by content, so the commit need not be in the history of HEAD: a note checked on a
 * branch that was squash-merged, or rebased, is compared with the files it was checked against.
 */
function filesChangedSince(root: string, commit: string): Set<string> | null {
  const known = git(root, "cat-file", "-e", `${commit}^{commit}`).ok;
  const diff = known ? git(root, "diff", "--name-only", commit, "HEAD") : null;
  return diff?.ok ? new Set(diff.out.split("\n").filter(Boolean)) : null;
}

/**
 * The anchored paths of a note that are in `changed`, each once. A path#symbol anchor counts as
 * changed when its file changed. An anchor in `gone` is missing, which says more, so it is not
 * counted twice. Another anchor on the same file still counts.
 */
function movedAnchors(note: Pick<StoredNote, "anchors">, changed: Set<string>, gone: Set<string> = new Set()): string[] {
  const moved = note.anchors
    .filter((anchor) => !gone.has(anchor))
    .map((anchor) => splitAnchor(anchor).path)
    // git names each file in one form, and an anchor may say "./src/a.ts".
    .filter((path) => [...changed].some((file) => file === samePath(path) || file.startsWith(`${samePath(path)}/`)));
  return [...new Set(moved)];
}

/**
 * The anchors of a note that have no hash. Only they are compared by the commit of the last check:
 * a folder, and the anchors of a note that an older kb wrote.
 */
const looseAnchors = (note: Pick<StoredNote, "anchors" | "anchor_hashes">) => note.anchors.filter((anchor) => note.anchor_hashes?.[anchor] === undefined);

/**
 * The anchors of one note that changed after its last check, in the checkout at `root`. An anchor
 * with a hash is compared with the file as it is now. For the others it runs git, so this is for
 * a command (`kb show`), not for a hook: they give nothing when the note has no commit or the
 * clone does not have it.
 */
export function changedSinceCheck(note: Pick<StoredNote, "anchors" | "anchor_hashes" | "verified_at_commit">, root: string): string[] {
  const read = anchorReader();
  const hashed = hashChanged(note, root, read);
  const loose = looseAnchors(note);
  const changed = note.verified_at_commit && loose.length > 0 ? filesChangedSince(root, note.verified_at_commit) : null;
  return [...hashed, ...(changed ? movedAnchors({ anchors: loose }, changed, new Set(missingAnchors(note, root, read).map((m) => m.anchor))) : [])];
}

type Found = Pick<StaleCandidate, "reason" | "detail" | "commit" | "paths" | "commitPaths">;

/** Anchor checks need the repo on disk, so they cover only notes of the repo at `repoPath`. */
function anchorCandidates(note: StoredNote, root: string, changedSince: (commit: string) => Set<string> | null, read: AnchorReader): Found[] {
  const found: Found[] = [];
  // An anchor with a hash needs no commit. So a commit that the clone does not have is a reason only when an anchor has no hash.
  const loose = looseAnchors(note);
  const commit = note.verified_at_commit;
  const changed = commit && loose.length > 0 ? changedSince(commit) : null;
  if (commit && loose.length > 0 && changed === null) {
    found.push({ reason: "commit-unknown", detail: `commit ${commit} is not in this clone (a shallow clone, or a commit of a branch that was never fetched or is deleted)` });
  }

  const missing = missingAnchors(note, root, read);
  const moved = changed ? movedAnchors({ anchors: loose }, changed, new Set(missing.map((m) => m.anchor))) : [];
  const hashed = hashChanged(note, root, read);
  if (missing.length > 0) found.push({ reason: "anchor-missing", detail: missing.map((m) => m.detail).join("; ") });
  if (hashed.length > 0 || moved.length > 0) {
    const detail = [hashed.length > 0 ? `${CHANGED_MARK}: ${hashed.join(", ")}` : "", moved.length > 0 ? `changed since ${commit}: ${moved.join(", ")}` : ""].filter(Boolean).join("; ");
    found.push({ reason: "anchor-changed", detail, paths: [...hashed, ...moved], ...(commit && moved.length > 0 ? { commit, commitPaths: moved } : {}) });
  }
  return found;
}

export function findStale(store: Store, repoPath: string, now: Date = new Date()): StaleResult {
  const repo = resolveRepo(repoPath, store);
  const result: StaleResult = { scope: repo.scope, head: repo.head, notes: 0, candidates: [] };
  if (!store.exists()) return result;

  // Promoted notes live in an instruction file now, so that file owns them. Like the audit, the
  // check covers one scope: the repo's notes in a repo, the global notes outside any repo.
  const scope = repo.scope ?? "global";
  const all = store.notes();
  const notes = all.filter((n) => !n.promoted_to && n.scope === scope);
  const add = (note: StoredNote, reason: StaleReason, detail: string, more: Pick<StaleCandidate, "commit" | "paths" | "commitPaths"> = {}) => result.candidates.push({ id: note.id, title: note.title, scope: note.scope, reason, detail, ...more });

  // One git call per distinct commit, not one per anchor.
  const diffs = new Map<string, Set<string> | null>();
  const changedSince = (commit: string): Set<string> | null => {
    if (!diffs.has(commit)) diffs.set(commit, filesChangedSince(repo.root!, commit));
    return diffs.get(commit)!;
  };

  const { decayDays, expireDays } = store.config();
  const read = anchorReader();
  const active = lastActivity(store);
  const judged = judgments(store);
  const loads = loadsSince(store, new Map(notes.map((n) => [n.id, n.last_verified])));
  const days = (iso: string) => Math.floor((now.getTime() - new Date(iso).getTime()) / 86_400_000);
  const ago = (n: number) => (n <= 0 ? "today" : `${n} ${n === 1 ? "day" : "days"} ago`);
  for (const note of notes) {
    if (repo.root && repo.head && note.scope === repo.scope) {
      for (const { reason, detail, ...more } of anchorCandidates(note, repo.root, changedSince, read)) add(note, reason, detail, more);
    }
    // Expired: the note had no activity and nobody checked it for expireDays. It says more than
    // decayed, so a note gets one of the two.
    const lastActive = active.get(note.id);
    const seen = lastActive && lastActive > note.last_verified ? lastActive : note.last_verified;
    if (days(seen) > expireDays) add(note, "expired", `no use and no check for ${days(seen)} days`);
    else if (days(note.last_verified) > decayDays) add(note, "decayed", `last verified ${days(note.last_verified)} days ago`);
    // What sessions said of the note, on any machine. A verdict from before the last check is
    // about an older text, so a verification clears both reasons.
    const verdicts = judged.get(note.id) ?? { notNeeded: [] };
    const since = (t: string | undefined): t is string => t !== undefined && t > note.last_verified;
    const helped = since(verdicts.helped);
    if (since(verdicts.wrong)) add(note, "judged-wrong", `a session judged it wrong ${ago(days(verdicts.wrong))}, after the last check`);
    const notNeeded = verdicts.notNeeded.filter(since).length;
    const unneeded = notNeeded >= NOT_NEEDED_SESSIONS && !helped;
    if (unneeded) add(note, "not-needed", `at least ${notNeeded} sessions judged it not needed since the last check, and none said it helped`);
    // Loads that no session used cost context and give nothing back. The counts are of this
    // machine's log, after the last check. A verdict helped on any machine clears both.
    const load = loads.get(note.id);
    if (!load || helped) continue;
    if (load.fired >= LOUD_TRIGGER_FIRES && !unneeded) add(note, "loud-trigger", `a trigger loaded it ${load.fired} times on this machine since the last check, and no session said it helped`);
    // A note that loads only at its trigger now takes no line, whatever it took before. So does a note that no person confirmed.
    const lined = !note.unconfirmed && !loadsAtTrigger(note);
    if (lined && load.index >= UNUSED_LINE_STARTS && !load.opened) add(note, "unused-line", `the session-start index showed it ${load.index} times on this machine since the last check, and no session opened it or said it helped`);
  }

  // Possible duplicates, by the measure of `kb add`: two notes of the scope that are close in
  // their words. The newer one is the candidate. A pair has one scope, because a merge has one:
  // `kb add` catches a repo note that is close to a global note, when the note is written. In a
  // repo the global notes still give word weights, as they do for `kb add`. The check is built
  // once, and each note of the scope asks it.
  const near = neighborCheck(all.filter((n) => n.scope === scope || n.scope === "global"), scope);
  const byId = new Map(notes.map((n) => [n.id, n]));
  const paired = new Set<string>();
  for (const note of notes) {
    for (const close of near(note)) {
      const other = byId.get(close.id);
      const pair = [note.id, close.id].sort().join("\n");
      if (!other || paired.has(pair)) continue;
      paired.add(pair);
      // Two notes of one time go by id, so the answer does not depend on the order of the store.
      const otherFirst = other.created < note.created || (other.created === note.created && other.id < note.id);
      const [older, newer] = otherFirst ? [other, note] : [note, other];
      add(newer, "duplicate", `close to ${older.id}: both have ${close.shared.join(", ")}`);
    }
  }

  result.candidates.sort((a, b) => a.id.localeCompare(b.id) || STALE_REASONS.indexOf(a.reason) - STALE_REASONS.indexOf(b.reason));
  result.notes = new Set(result.candidates.map((c) => c.id)).size;
  return result;
}

// ---- the count cache, so a session start never pays for the checks ----

interface CacheEntry {
  head: string | null;
  day: string;
  notes: number;
}

const cachePath = (store: Store) => store.statePath("stale.json");
const today = (now: Date) => now.toISOString().slice(0, 10);

function readCache(store: Store): Record<string, CacheEntry> {
  try {
    return JSON.parse(readFileSync(cachePath(store), "utf8")) as Record<string, CacheEntry>;
  } catch {
    return {};
  }
}

/** Save what `kb stale` found for the hooks: the count for a session start, and the notes on changed files for each load of a note. */
export function saveStaleCount(store: Store, result: StaleResult, now: Date = new Date()): void {
  if (!store.exists()) return;
  store.ensure(); // keeps .state/ out of git in a store made by an older version
  const cache = readCache(store);
  cache[result.scope ?? "global"] = { head: result.head, day: today(now), notes: result.notes };
  writeAtomic(cachePath(store), JSON.stringify(cache));
  saveChanged(store, result);
}

/** The cached count for a scope. `fresh` is false when HEAD or the day changed since it was computed. */
export function cachedStaleCount(store: Store, scope: string | null, head: string | null, now: Date = new Date()): { notes: number; fresh: boolean } | null {
  const entry = readCache(store)[scope ?? "global"];
  if (!entry) return null;
  return { notes: entry.notes, fresh: entry.head === head && entry.day === today(now) };
}

/**
 * Write verdicts, or what takes them back, to the log: `kb verdict` and a recovery both do. A
 * verdict changes what `kb stale` says, so the count that a session start reads is old then.
 * What takes a verdict back makes the roll-up due. False when the log was not written.
 */
export function recordVerdicts(store: Store, events: Extract<LogEvent, { ev: "verdict" | "unverdict" }>[], at?: Date): boolean {
  const retracts = events.some((e) => e.ev === "unverdict");
  // The roll-up is due before the log changes, so a stop after the line cannot lose it. A taken-back
  // verdict that the other machines keep is worse than a roll-up that runs for nothing.
  if (retracts && !markRollUpDue(store)) return false;
  if (!logEvent(store, events, at)) return false;
  // Again, now that the log has the line: a roll-up that began in between read the log without it, and must not clear the first stamp.
  if (retracts) markRollUpDue(store);
  clearStaleCache(store);
  return true;
}

/** Every write to the store can change the answer. */
export function clearStaleCache(store: Store): void {
  rmSync(cachePath(store), { force: true });
}

// ---- the notes on changed files, so a hook can say it when a note loads ----
//
// An anchor with a hash needs none of this: a hook hashes the file and compares. The record below
// is for the anchors with no hash, which only git can compare.

/** The commit of the last check of a note, and its anchored paths that changed after it. */
interface Changed {
  commit: string;
  paths: string[];
}

/** The line that marks a note on a changed file, at a load and in `kb show`. */
export const CHANGED_MARK = "changed since the last check";

/** What to do with a note on a changed file. The session that uses the note has the code open, so it does the check. */
export const changedAsk = (note = "such a note", id = "<id>") =>
  `Read the code before you act on ${note}. If the note still holds, run \`kb verify ${id}\`. If it does not, update it with \`kb add\`. If you cannot fix it now, run \`kb verdict wrong ${id}\`.`;
export const CHANGED_ASK = changedAsk();

/** The line over the lines of an anchor that changed after the last check of a note. */
export const CHANGED_LINES = "The lines that changed since the last check (- then, + now):";

/** What `kb show` says of anchors whose changed lines kb cannot tell. It does not guess them. */
export const changedUnknown = (anchors: string[]) =>
  `kb cannot show the changed lines of ${anchors.join(", ")}: no commit holds the text that the last check saw, or the file is binary, too large or outside the checkout.`;

/**
 * A file apart from the count. A write to the store clears the count. This file stays, because
 * each record holds for one commit of one note: a check of the note gives the note a new commit,
 * and the record then says nothing.
 */
const changedPath = (store: Store) => store.statePath("changed.json");

function readChanged(store: Store): Record<string, Record<string, Changed>> {
  try {
    return JSON.parse(readFileSync(changedPath(store), "utf8")) as Record<string, Record<string, Changed>>;
  } catch {
    return {};
  }
}

/** The anchor checks need a checkout, so only a `kb stale` in a repo replaces the record of its scope. */
function saveChanged(store: Store, result: StaleResult): void {
  if (!result.scope || !result.head) return;
  const all = readChanged(store);
  const mine: Record<string, Changed> = {};
  for (const c of result.candidates) if (c.reason === "anchor-changed" && c.commit && c.commitPaths) mine[c.id] = { commit: c.commit, paths: c.commitPaths };
  if (Object.keys(mine).length === 0 && !all[result.scope]) return;
  all[result.scope] = mine;
  writeAtomic(changedPath(store), JSON.stringify(all));
}

/**
 * For the notes of one repo: the anchors with no hash that changed after the last check of a
 * note, as the last `kb stale` found them. It reads one small file and runs no git, so a hook can
 * afford it. A session start runs `kb stale` in the background when HEAD moved, so the answer can
 * lack the changes of the newest commits for a moment. It never names a change that a check covered.
 */
export function changedNotes(store: Store, scope: string): (note: Pick<StoredNote, "id" | "scope" | "anchors" | "anchor_hashes" | "verified_at_commit">) => string[] {
  let records: Record<string, Changed> | undefined;
  return (note) => {
    if (note.scope !== scope || !note.verified_at_commit || note.anchors.length === 0) return [];
    records ??= readChanged(store)[scope] ?? {};
    const record = records[note.id];
    if (!record || record.commit !== note.verified_at_commit || !Array.isArray(record.paths)) return [];
    // An anchor that left the note since then is no reason, and an anchor with a hash has its own compare.
    const anchored = looseAnchors(note).map((anchor) => splitAnchor(anchor).path.replace(/\/+$/, ""));
    return record.paths.filter((path) => typeof path === "string" && anchored.some((anchor) => covers(anchor, path.replace(/\/+$/, ""))));
  };
}

/**
 * For the notes of one repo, at the moment a note loads: the anchors of a note that changed after
 * its last check. With the checkout at `root`, an anchor with a hash is compared with the file as
 * it is now, so the answer is exact at every moment. The anchors with no hash come from the record
 * of the last `kb stale`. It reads files only, so a hook can afford it.
 */
export function changedAtLoad(store: Store, scope: string, root: string | null, read: AnchorReader = anchorReader()): (note: Pick<StoredNote, "id" | "scope" | "anchors" | "anchor_hashes" | "verified_at_commit">) => string[] {
  const recorded = changedNotes(store, scope);
  return (note) => (note.scope !== scope ? [] : [...(root ? hashChanged(note, root, read) : []), ...recorded(note)]);
}
