// An audit: the changes /kb:audit proposes for the notes of one scope, and the picks the user makes
// in the page. A repo audit covers the repo's notes, and can move a rule into the repo's CLAUDE.md
// or AGENTS.md. A global audit, run outside any repo, covers the global notes, and can move a global
// rule into the global instructions file. The agent writes the proposal with `kb audit propose`. The page shows one card per
// note, and Apply makes every pick in one commit. A note the user sends back for a rewrite waits in
// the audit file for the agent's next run.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { type Journal, type JournalFile, JournalKept, clearJournal, perform } from "./audit-journal.ts";
import { budgetOf } from "./context.ts";
import { locked } from "./locked.ts";
import { type InstructionsFile, type Splice, checkWritable, fileName, instructionsFor, hasRule, insertRule, readInstructions, shortPath, spliceOf } from "./instructions.ts";
import { KbError, type Note, serializeNote, validateNote } from "./note.ts";
import type { RepoInfo } from "./scope.ts";
import { rejectSecrets } from "./secrets.ts";
import { clearStaleCache } from "./stale.ts";
import { type Store, type StoredNote, git, writeAtomic } from "./store.ts";
import { kickSync } from "./sync.ts";
import type { AuditAction, AuditCard, AuditData, AuditNote, AuditPick, AuditPromote, AuditResult, AuditUndone } from "./wire.ts";
import { checkedHashes, logWrites, nowIso } from "./write.ts";

/** The card shows `why` as one short line, so it stays brief. */
export const WHY_MAX = 140;

export const ACTIONS = ["rewrite", "trash", "merge", "keep", "promote"] as const;

/** One proposal, as the agent writes it. */
export interface AuditItem {
  id: string;
  action: AuditAction;
  /** One line: why this action. */
  why: string;
  /** For a keep: the agent checked the note against the code or a source, so a keep records the check. */
  checked?: boolean;
  /** What `kb stale` or `kb budget` said about the note. */
  reason?: string;
  /** Cards with the same group sit together, after a divider with this name. */
  group?: string;
  /** For a rewrite or a merge: the new text. A field left out keeps the note's own. */
  title?: string;
  body?: string;
  /** For a merge: the notes that go to the trash. The note `id` keeps every fact. For a promote: the notes whose rule the text holds too, so they move with it. */
  merge?: string[];
  /** For a promote: the text to add to the instruction file of the audit's scope. */
  rule?: string;
  /** For a promote: the heading to add it under. */
  section?: string;
  /** Each note on the card (the note and its merge partners) as it was at the proposal: a hash of its file. */
  revs?: Record<string, string>;
}

export interface Audit {
  scope: string;
  /** The repo the agent ran in, and its HEAD then. A keep or a rewrite in the page records that commit. */
  root: string | null;
  head: string | null;
  created: string;
  items: AuditItem[];
  /** Set by Apply. The page then shows the result, and the agent reads the requests. */
  result?: AuditResult;
  /** What `kb audit undo` needs to take the last Apply of this scope back. A new proposal keeps it. */
  applied?: Applied;
}

/** A note file as the Apply found it or left it: its path in the store, and its text. */
export interface NoteFile {
  path: string;
  text: string;
}

/** One note that an Apply changed, with its file before and after. A trash moves the file to trash/. */
export interface AppliedNote {
  id: string;
  before: NoteFile;
  after: NoteFile;
}

/**
 * The last Apply of a scope: what an undo needs, and nothing it would have to look up. The store's
 * history is not one of those things, since a sync can squash or rewrite the commit of an Apply.
 */
export interface Applied {
  /** Random, one for each Apply. The page names it in an undo, so a page that shows an older Apply cannot take back a newer one. */
  id: string;
  /** The time of the Apply, as in its result. */
  at: string;
  /** False when the Apply changed no note. */
  wrote: boolean;
  /** The notes that the Apply changed, with their files before and after. */
  notes: AppliedNote[];
  /** The rules that the Apply added to an instruction file, which the store's git does not hold. Each has only its lines and their neighbours. */
  instructions?: { name: string; path: string; created?: true; splices: Splice[] };
  /** Set by `kb audit undo`, once its commit exists. A second undo then has nothing to take back. */
  undone?: AuditUndone;
}

/** The line in the commit message of an Apply, for the person who reads the log. An undo never looks for it. */
export const applyLine = (id: string) => `kb-apply: ${id}`;

/** The paths among `paths` that have a change that is not committed. Empty when the store does not commit. */
export function uncommitted(store: Store, paths: string[]): string[] {
  if (!store.isGitRepo() || !store.config().autocommit || paths.length === 0) return [];
  const listed = git(store.home, "status", "--porcelain", "--untracked-files=all", "--", ...[...new Set(paths.map((path) => relative(store.home, path)))].map((path) => `:(literal)${path}`));
  return listed.out.split("\n").filter(Boolean).map((line) => line.replace(/^\s*\S+\s+/, ""));
}

const FILE = "audits.json";

const DAY_MS = 86_400_000;

const readRaw = (store: Store): Record<string, Audit> => {
  try {
    return JSON.parse(readFileSync(store.statePath(FILE), "utf8")) as Record<string, Audit>;
  } catch {
    return {};
  }
};

/** A receipt is kept as long as the trash keeps notes (`trashDays`): a note that an undo needs may be in the trash until then. */
const expired = (store: Store, applied: Applied | undefined) => applied !== undefined && Date.parse(applied.at) < Date.now() - store.config().trashDays * DAY_MS;

/** The audits of this machine, without a receipt that is older than the trash keeps notes. */
export function readAll(store: Store): Record<string, Audit> {
  const all = readRaw(store);
  for (const audit of Object.values(all)) if (expired(store, audit.applied)) delete audit.applied;
  return all;
}

/** True when the audits file holds a receipt that is expired. */
export const hasExpiredReceipts = (store: Store): boolean => Object.values(readRaw(store)).some((audit) => expired(store, audit.applied));

/** Delete the expired receipts from the audits file, not only from the list. Call it inside the lock. */
export function dropExpiredReceipts(store: Store): void {
  const all = readRaw(store);
  let changed = false;
  for (const audit of Object.values(all)) {
    if (expired(store, audit.applied)) {
      delete audit.applied;
      changed = true;
    }
  }
  if (changed) writeAll(store, all);
}

/** What an Apply or an undo sets in the audits once its commit exists. The journal keeps it until then. */
export type Final = { kind: "apply"; scope: string; created: string; result: AuditResult; applied: Applied } | { kind: "undo"; scope: string; id: string; undone: AuditUndone };

/** The receipt of an Apply that was taken back: it keeps no text, so the notes of the Apply do not stay in the audits file. */
export const used = (applied: Applied, undone: AuditUndone): Applied => ({ id: applied.id, at: applied.at, wrote: applied.wrote, notes: [], undone });

/** Set the state that follows a commit. It also runs for a commit whose process stopped before it got here. */
export function settle(store: Store, final: Final): void {
  const all = readAll(store);
  const audit = all[final.scope];
  if (final.kind === "apply") {
    // A newer proposal replaced the audit: the Apply stands, its result belongs to the old audit.
    if (audit?.created === final.created) audit.result = final.result;
    if (audit) audit.applied = final.applied;
  } else if (audit?.applied?.id === final.id) {
    audit.applied = used(audit.applied, final.undone);
  }
  writeAll(store, all);
  clearStaleCache(store);
}

export function writeAll(store: Store, audits: Record<string, Audit>): void {
  writeAtomic(store.statePath(FILE), `${JSON.stringify(audits, null, 2)}\n`);
}

export function readAudit(store: Store, scope: string): Audit | undefined {
  return readAll(store)[scope];
}

/** A hash of the note's file. Any edit since the proposal changes it, also one made outside kb. */
const rev = (note: StoredNote): string => createHash("sha256").update(readFileSync(note.path)).digest("hex").slice(0, 16);

/** The notes of the store that are active now, by id. */
const activeNotes = (store: Store) => new Map(store.notes().map((n) => [n.id, n]));

/**
 * A proposal fits only the notes it was written for. It is live while every note on its card is
 * still active and unchanged. Otherwise its text could overwrite a newer edit.
 */
function drift(item: AuditItem, active: Map<string, StoredNote>): string | undefined {
  for (const id of [item.id, ...(item.merge ?? [])]) {
    const note = active.get(id);
    if (!note) return `${id} is no longer an active note`;
    if (item.revs?.[id] !== undefined && item.revs[id] !== rev(note)) return `${id} changed after the agent proposed it`;
  }
  return undefined;
}
const live = (item: AuditItem, active: Map<string, StoredNote>) => drift(item, active) === undefined;

/** The scopes that have an audit with picks still to make: not applied, and with at least one card left. */
export function openAudits(store: Store): string[] {
  const active = activeNotes(store);
  return Object.values(readAll(store))
    .filter((a) => !a.result && a.items.some((item) => live(item, active)))
    .map((a) => a.scope)
    .sort();
}

const text = (value: unknown, field: string, i: number): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new KbError(`items[${i}].${field}: must be text`);
  return value;
};

/** Check the agent's proposal against the store, and save it. It replaces an earlier audit of the scope. */
export function proposeAudit(store: Store, input: unknown, repo: RepoInfo): Audit {
  const raw = input as { items?: unknown } | null;
  if (raw === null || typeof raw !== "object" || !Array.isArray(raw.items)) throw new KbError('kb audit propose reads {"items": [...]}, from --file <path> or on stdin');
  const scope = repo.scope ?? "global";
  return locked(store, `save the audit of ${scope}`, () => proposeLocked(store, raw.items as unknown[], scope, repo));
}

function proposeLocked(store: Store, rawItems: unknown[], scope: string, repo: RepoInfo): Audit {
  const active = activeNotes(store);
  const seen = new Set<string>();
  const items = rawItems.map((value, i): AuditItem => {
    const item = value as Record<string, unknown>;
    if (item === null || typeof item !== "object") throw new KbError(`items[${i}]: must be an object`);
    const id = item.id;
    if (typeof id !== "string" || !active.has(id)) throw new KbError(`items[${i}].id: no active note "${String(id)}"`);
    const note = active.get(id)!;
    // Each audit covers one scope: a repo audit has no global note, and the global audit has no repo note.
    const where = (n: StoredNote) => (n.scope === "global" ? "Run the global audit outside any repo." : "Run the audit inside that repo.");
    const check = (n: StoredNote, field: string) => {
      if (n.scope !== scope) throw new KbError(`items[${i}]${field}: ${n.id} belongs to ${n.scope}. ${where(n)}`);
      if (n.promoted_to) throw new KbError(`items[${i}]${field}: ${n.id} is in ${n.promoted_to} already`);
    };
    check(note, "");
    const action = item.action as AuditAction;
    if (!ACTIONS.includes(action)) throw new KbError(`items[${i}].action: must be one of ${ACTIONS.join(", ")}`);
    const why = text(item.why, "why", i);
    if (!why) throw new KbError(`items[${i}].why: required`);
    if (why.length > WHY_MAX) throw new KbError(`items[${i}].why: ${why.length} characters, at most ${WHY_MAX}. Say only the evidence for the pick.`);
    if (item.checked !== undefined && typeof item.checked !== "boolean") throw new KbError(`items[${i}].checked: must be true or false`);
    if (item.checked === true && action !== "keep") throw new KbError(`items[${i}].checked: only a keep has it`);
    const merge = item.merge;
    if (action === "merge" && (!Array.isArray(merge) || merge.length === 0)) throw new KbError(`items[${i}].merge: a merge names the notes that go to the trash`);
    if (merge !== undefined && action !== "merge" && action !== "promote") throw new KbError(`items[${i}].merge: only a merge or a promote has it`);
    if (merge !== undefined && !Array.isArray(merge)) throw new KbError(`items[${i}].merge: must be a list of ids`);
    const others = (merge ?? []) as unknown[];
    for (const other of others) {
      if (typeof other !== "string" || !active.has(other) || other === id) throw new KbError(`items[${i}].merge: no other active note "${String(other)}"`);
      check(active.get(other)!, ".merge");
    }
    const title = text(item.title, "title", i), body = text(item.body, "body", i);
    if (action === "rewrite" && title === undefined && body === undefined) throw new KbError(`items[${i}]: a rewrite needs the new title or body`);
    if ((title !== undefined || body !== undefined) && action !== "rewrite" && action !== "merge") throw new KbError(`items[${i}]: only a rewrite or a merge has new text`);
    const rule = text(item.rule, "rule", i), section = text(item.section, "section", i);
    if (action === "promote" && rule === undefined) throw new KbError(`items[${i}].rule: a promote needs the text to add to the instructions file`);
    if ((rule !== undefined || section !== undefined) && action !== "promote") throw new KbError(`items[${i}]: only a promote has a rule or a section`);
    for (const each of [id, ...(others as string[])]) {
      if (seen.has(each)) throw new KbError(`items[${i}]: ${each} is in the audit twice`);
      seen.add(each);
    }
    return {
      id,
      action,
      why,
      ...(item.checked === true ? { checked: true } : {}),
      ...(text(item.reason, "reason", i) ? { reason: item.reason as string } : {}),
      ...(text(item.group, "group", i) ? { group: item.group as string } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(others.length > 0 ? { merge: others as string[] } : {}),
      ...(rule !== undefined ? { rule: rule.trim() } : {}),
      ...(section !== undefined ? { section: section.trim() } : {}),
      revs: Object.fromEntries([id, ...(others as string[])].map((each) => [each, rev(active.get(each)!)])),
    };
  });
  if (items.length === 0) throw new KbError("the audit has no items. Say there is nothing to change instead.");
  const all = readAll(store);
  // The new audit replaces the old one, but the last Apply can still be taken back.
  const applied = all[scope]?.applied;
  const audit: Audit = { scope, root: repo.root, head: repo.head, created: nowIso(), items, ...(applied && !applied.undone ? { applied } : {}) };
  all[scope] = audit;
  writeAll(store, all);
  return audit;
}

/** What the page shows: each card with its note as it is now, and the index as it is now. */
export function auditData(store: Store, scope: string): AuditData {
  const audit = readAudit(store, scope);
  if (!audit) throw new KbError(`no audit for ${scope}. Run /kb:audit ${scope === "global" ? "outside any repo" : "in that repo"}.`);
  const active = activeNotes(store);
  const budget = budgetOf(store, audit.scope === "global" ? null : audit.scope);
  const rows = new Map(budget.notes.map((n) => [n.id, n]));
  const shown = (n: StoredNote): AuditNote => ({
    id: n.id,
    title: n.title,
    kind: n.kind,
    scope: n.scope,
    body: n.body,
    place: rows.get(n.id)?.shown ?? "hidden",
    chars: rows.get(n.id)?.chars ?? 0,
  });
  // A note that changed or left since the proposal is not on a card: the proposal no longer fits it.
  // So is a card whose action this kb does not know: an older kb wrote it, and Apply would refuse it.
  const items = audit.items.filter((item) => ACTIONS.includes(item.action) && live(item, active));
  // A promote card shows the file as it will be when every card before it is accepted, as Apply
  // adds the rules in this order. So two rules in one new section add its heading once. The file is
  // read once, and only when a card needs it.
  const previews = new Map<string, { above: string[]; added: string[]; present?: true }>();
  let file: InstructionsFile | undefined;
  const promoting = items.filter((item) => item.action === "promote");
  if (promoting.length > 0) {
    file = instructionsFor(store, audit.scope, audit.root);
    let content = readInstructions(file);
    for (const item of promoting) {
      const { content: after, above, added } = insertRule(content, item.rule!, item.section);
      const present = hasRule(content, item.rule!);
      previews.set(item.id, { above, added, ...(present ? { present: true as const } : {}) });
      if (!present) content = after;
    }
  }
  const promote = (item: AuditItem): AuditPromote => ({
    file: file!.name,
    path: shortPath(file!.path),
    link: file!.link,
    ...(file!.create ? { create: true } : {}),
    ...(item.section ? { section: item.section } : {}),
    ...previews.get(item.id)!,
    rule: item.rule!,
  });
  const cards: AuditCard[] = items
    .map((item) => ({
      id: item.id,
      action: item.action,
      why: item.why,
      ...(item.checked ? { checked: true } : {}),
      reason: item.reason,
      group: item.group,
      note: shown(active.get(item.id)!),
      proposed: item.title !== undefined || item.body !== undefined ? { title: item.title ?? active.get(item.id)!.title, body: item.body ?? active.get(item.id)!.body } : undefined,
      merge: item.merge?.map((id) => shown(active.get(id)!)),
      ...(item.action === "promote" ? { promote: promote(item) } : {}),
    }));
  return {
    scope: audit.scope,
    created: audit.created,
    cards,
    // The page counts the hidden notes that this audit can give a line. The limit is characters, so it gets sizes, not places.
    index: { lines: budget.index.lines, hidden: budget.makeRoomFor.length, room: budget.room, others: budget.globalAudit ? 0 : budget.index.hidden - budget.makeRoomFor.length },
    hidden: budget.makeRoomFor.map((id) => ({ id, chars: rows.get(id)!.chars })),
    result: audit.result && withUndo(audit.result, audit.applied),
  };
}

/** An Apply can be taken back while it changed notes and nobody took it back yet. */
export const canUndo = (applied: Applied | undefined) => applied !== undefined && applied.wrote && !applied.undone;

/** The result as the page gets it: with whether its Undo button shows, and what an undo did. */
const withUndo = (result: AuditResult, applied: Applied | undefined): AuditResult => (applied?.at === result.at ? { ...result, applyId: applied.id, undoable: canUndo(applied), ...(applied.undone ? { undone: applied.undone } : {}) } : result);

/**
 * Make the user's picks, in one commit. Every pick is checked before the first note changes.
 * A pick may only make a change its card allows: the page cannot trash a note that is not on a card.
 * The command holds the store's lock from its first read to its last write, and a commit that git
 * refuses puts every file back.
 */
export function applyAudit(store: Store, scope: string, input: unknown): AuditResult {
  return locked(store, `apply the audit of ${scope}`, () => applyLocked(store, scope, input));
}

function applyLocked(store: Store, scope: string, input: unknown): AuditResult {
  const all = readAll(store);
  const audit = all[scope];
  if (!audit) throw new KbError(`no audit for ${scope}`);
  if (audit.result) throw new KbError("this audit is applied already. Run /kb:audit again for a new one.");
  const picks = (input as { picks?: unknown } | null)?.picks;
  if (!Array.isArray(picks)) throw new KbError('apply takes {"picks": [...]}');
  const items = new Map(audit.items.map((item) => [item.id, item]));
  const active = activeNotes(store);
  const result: AuditResult = { at: nowIso(), rewritten: [], merged: [], trashed: [], kept: [], checked: [], requests: [], promoted: [] };
  const done = new Set<string>();
  const now = nowIso();
  // The agent read the code at the head of the audit, so the hashes are of the files at that commit, not of the files now.
  const verifiedAt = (note: StoredNote) =>
    note.scope !== "global" && note.scope === audit.scope && audit.head ? { verified_at_commit: audit.head, anchor_hashes: audit.root ? checkedHashes(note.anchors, audit.root, audit.head) : undefined } : {};
  /** The note as the pick leaves it, checked now, so a bad pick stops the apply before the first change. */
  const next = (note: StoredNote, fields: Partial<Note>, i: number): Note => {
    const { path: _path, trashed: _trashed, ...stored } = note;
    try {
      return validateNote({ ...stored, ...fields });
    } catch (error) {
      throw new KbError(`picks[${i}]: ${note.id}: ${(error as Error).message}`);
    }
  };

  // The instruction file of the scope, resolved when the first promote pick needs it.
  let target: InstructionsFile | undefined;
  const promotedTo = () => fileName((target ??= instructionsFor(store, audit.scope, audit.root)));

  const plan = (picks as AuditPick[]).map((pick, i) => {
    if (pick === null || typeof pick !== "object" || typeof pick.id !== "string") throw new KbError(`picks[${i}]: needs an id`);
    const item = items.get(pick.id);
    if (!item) throw new KbError(`picks[${i}]: ${pick.id} is not in this audit`);
    if (done.has(pick.id)) throw new KbError(`picks[${i}]: ${pick.id} is picked twice`);
    done.add(pick.id);
    const changed = drift(item, active);
    if (changed) throw new KbError(`${changed}. Reload the page, or run /kb:audit again.`);
    const note = active.get(pick.id)!;
    // A promote card offers no rewrite: its text is the rule.
    const allowed = item.action === "promote" ? ["promote", "keep", "ask", "trash"] : ["rewrite", "trash", "keep", "ask", ...(item.merge ? ["merge"] : [])];
    if (!allowed.includes(pick.action)) throw new KbError(`picks[${i}].action: ${pick.action} is not an action for ${pick.id}`);
    if (pick.action === "ask" && (typeof pick.request !== "string" || !pick.request.trim())) throw new KbError(`picks[${i}]: say what is wrong with ${pick.id}`);
    // A trash takes every note on the card: on a card with several notes, the user trashes them all.
    const partners = (item.merge ?? []).map((id) => active.get(id)!);
    const leaving = pick.action === "trash" ? [note, ...partners] : pick.action === "merge" ? partners : [];
    for (const each of leaving) if (existsSync(store.notePath(each, true))) throw new KbError(`cannot trash ${each.id}: the trash has a note with that id`);
    // A rewrite takes the user's text, or else the agent's. Without either there is nothing to write.
    const title = pick.title ?? item.title, body = pick.body ?? item.body;
    if (pick.action === "rewrite" && title === undefined && body === undefined) throw new KbError(`picks[${i}]: ${pick.id} has no new text. Edit it, or ask the agent for a rewrite.`);
    const text = { ...(title !== undefined ? { title } : {}), ...(body !== undefined ? { body } : {}) };
    if (pick.rule !== undefined && (pick.action !== "promote" || typeof pick.rule !== "string" || !pick.rule.trim())) throw new KbError(`picks[${i}].rule: only a promote has it, and it must be text`);
    const rule = pick.action === "promote" ? (pick.rule ?? item.rule)!.trim() : undefined;
    // New text reaches the synced store or the instructions file only without a secret in it.
    if (pick.action === "rewrite" || pick.action === "merge") rejectSecrets(text, `the new text of ${note.id}`);
    if (rule !== undefined) rejectSecrets({ rule }, `the rule of ${note.id}`);
    // A keep records the check only when someone looked: the user picked it on the card, or the agent
    // checked the note. A group kept in one key, or a card the user never opened, records nothing.
    // Keep both on a merge card only says the notes differ.
    const checked = pick.action === "keep" && !item.merge && (pick.checked === true || item.checked === true);
    // The note that stays loads where each merged note loaded, so it takes the triggers of all of them.
    const triggers = [...new Set([note, ...partners].flatMap((each) => each.triggers ?? []))];
    const fields: Partial<Note> | null =
      pick.action === "keep" ? (checked ? { last_verified: now, ...verifiedAt(note) } : null)
      : pick.action === "rewrite" ? { ...text, last_verified: now, ...verifiedAt(note) }
      : pick.action === "merge" ? { ...text, last_verified: now, ...verifiedAt(note), ...(triggers.length > 0 ? { triggers } : {}), supersedes: [...new Set([...(note.supersedes ?? []), ...item.merge!])] }
      : null;
    const moving = pick.action === "promote" ? [note, ...partners] : [];
    const written = fields ? [next(note, fields, i)] : moving.map((each) => next(each, { promoted_to: promotedTo() }, i));
    return { pick, item, note, checked, written, rule, leaving };
  });

  // The receipt of an undo holds each note's file before and after, so a note with a change that is not committed would
  // lose that change at an undo. A note like that stops the Apply, and the error names it.
  const touched = new Map<string, StoredNote>();
  for (const { written, leaving } of plan) for (const each of [...written.map((n) => active.get(n.id)!), ...leaving]) touched.set(each.id, each);
  const dirty = uncommitted(store, [...touched.values()].flatMap((note) => [note.path, store.notePath(note, true)]));
  if (dirty.length > 0) throw new KbError(`cannot apply: ${dirty.join(", ")} ${dirty.length === 1 ? "has" : "have"} a change that is not committed yet. Run kb sync, then apply again.`);
  const beforeText = new Map([...touched.values()].map((note) => [note.id, readFileSync(note.path, "utf8")]));

  // Every rule goes into the instructions file before the first note changes. A note marked as moved
  // whose rule is not in the file would reach no session at all.
  const promotes = plan.filter((p) => p.pick.action === "promote");
  const splices: Splice[] = [];
  let instruction: Journal["instruction"];
  let instructions: Applied["instructions"];
  if (promotes.length > 0) {
    const file = target!;
    checkWritable(file);
    const original = readInstructions(file);
    let content = original;
    // A rule the file holds already is not added again: an Apply that failed after this write and
    // runs again must not add the same lines twice.
    for (const { rule, item } of promotes) {
      if (hasRule(content, rule!)) continue;
      const after = insertRule(content, rule!, item.section).content;
      splices.push({ ...spliceOf(content, after), rule: rule!.trim().split(/\r?\n/) });
      content = after;
    }
    if (splices.length > 0) {
      instruction = { path: file.path, before: file.create ? null : original, after: content };
      instructions = { name: file.name, path: file.path, ...(file.create ? { created: true as const } : {}), splices };
    }
  }

  // Every file as the Apply leaves it, in memory. A note is written where its file is, also when a
  // rename gave it a name that is not its id. A trash writes the file as `Store.move` does.
  const rel = (path: string) => relative(store.home, path);
  const files: JournalFile[] = [];
  const afterOf = new Map<string, NoteFile>();
  for (const { written } of plan) {
    for (const note of written) {
      const was = active.get(note.id)!;
      const text = serializeNote(note);
      // A pick that changes no byte (a checked keep in the second of the last check) is no change: it makes no commit and no receipt.
      if (text === beforeText.get(note.id)) continue;
      files.push({ path: rel(was.path), before: beforeText.get(note.id)!, after: text });
      afterOf.set(note.id, { path: rel(was.path), text });
    }
  }
  const leaving = new Map(plan.flatMap((p) => p.leaving).map((note) => [note.id, note] as const));
  for (const note of leaving.values()) {
    const { path: _path, trashed: _trashed, trashed_at: _at, ...rest } = note;
    const text = serializeNote({ ...rest, trashed_at: now });
    const to = rel(store.notePath(note, true));
    files.push({ path: to, before: null, after: text }, { path: rel(note.path), before: beforeText.get(note.id)!, after: null });
    afterOf.set(note.id, { path: to, text });
  }

  for (const { pick, item, note, checked, written, leaving: out } of plan) {
    switch (pick.action) {
      case "rewrite":
        result.rewritten.push(note.id);
        break;
      case "merge":
        result.merged.push({ kept: note.id, trashed: item.merge! });
        break;
      case "trash":
        result.trashed.push(...out.map((each) => each.id));
        break;
      case "ask":
        result.requests.push({ id: note.id, request: pick.request!.trim() });
        break;
      case "promote":
        result.promoted!.push(...written.map((each) => each.id));
        break;
      default:
        (checked ? result.checked : result.kept).push(note.id);
    }
  }
  const trashed = [...result.merged.flatMap((m) => m.trashed), ...result.trashed];
  const notes: AppliedNote[] = [...touched.values()].filter((note) => afterOf.has(note.id)).map((note) => ({ id: note.id, before: { path: rel(note.path), text: beforeText.get(note.id)! }, after: afterOf.get(note.id)! }));
  const id = randomBytes(6).toString("hex");
  const applied: Applied = { id, at: result.at, wrote: notes.length > 0, notes, ...(instructions ? { instructions } : {}) };
  audit.result = result;
  if (notes.length > 0) {
    audit.applied = applied;
    const trailer = applyLine(id);
    const journal: Journal<Final> = { trailer, phase: "planned", files, ...(instruction ? { instruction } : {}), final: { kind: "apply", scope, created: audit.created, result, applied } };
    let committed: boolean;
    try {
      ({ committed } = perform(store, journal, `kb: apply the audit of ${scope}\n\n${trailer}`));
    } catch (error) {
      const kept = error instanceof JournalKept;
      throw new KbError(`cannot apply the audit of ${scope}: ${(error as Error).message}${kept ? "" : "\nNothing changed. Apply again when the cause is gone."}`);
    }
    writeAll(store, all);
    clearJournal(store);
    clearStaleCache(store);
    if (committed) kickSync(store);
  } else {
    // An Apply that changed nothing leaves the receipt of the last one that did.
    writeAll(store, all);
  }
  logWrites(store, "update", [...result.rewritten, ...result.merged.map((m) => m.kept), ...result.promoted!]);
  logWrites(store, "trash", trashed);
  logWrites(store, "verify", result.checked);
  return withUndo(result, audit.applied);
}
