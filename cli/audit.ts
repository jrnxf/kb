// An audit: the changes /kb:audit proposes for the notes of one scope, and the picks the user makes
// in the page. A repo audit covers the repo's notes, and can move a rule into the repo's CLAUDE.md
// or AGENTS.md. A global audit, run outside any repo, covers the global notes, and can move a global
// rule into the global instructions file. The agent writes the proposal with `kb audit propose`. The page shows one card per
// note, and Apply makes every pick in one commit. A note the user sends back for a rewrite waits in
// the audit file for the agent's next run.

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { AnchorHashes } from "./anchors.ts";
import { budgetOf } from "./context.ts";
import { recordRuleFile } from "./rule-files.ts";
import { type InstructionsFile, type Splice, checkWritable, fileName, instructionsFor, hasRule, insertRule, readInstructions, shortPath, spliceOf, writeInstructions, type Written } from "./instructions.ts";
import { KbError, type Note, serializeNote, validateNote } from "./note.ts";
import type { RepoInfo } from "./scope.ts";
import { rejectSecrets } from "./secrets.ts";
import { type Store, type StoredNote, git, noteBytes, writeAtomic } from "./store.ts";
import type { AuditAction, AuditCard, AuditData, AuditNote, AuditPick, AuditPromote, AuditResult, AuditUndone } from "./wire.ts";
import { afterWrite, checkedHashes, logWrites, nowIso } from "./write.ts";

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
  /**
   * The receipts of the Applies of this scope, oldest first, for `kb audit undo`. Each lives as
   * long as the trash keeps notes. A new proposal keeps the ones that are not taken back.
   */
  receipts?: Applied[];
  /** The token of the automatic run that wrote this proposal. Only that run applies it by itself. */
  auto?: string;
  /** Random, one for each proposal. The page sends it with Apply, so a page of an older proposal cannot apply this one. */
  rev?: string;
  /** Set on the cards that the weekly run left for the user: its trash, merge and promote cards. */
  weekly?: true;
}

/** The page asked for an Apply or an undo that no longer fits the audit of the scope. The server answers 409. */
export class StaleApplyError extends KbError {}

/**
 * A note file: its path in the store (under notes/ or trash/), and its bytes in base64. An undo
 * compares bytes, never decoded text: two different files can decode to one text.
 */
export interface NoteFile {
  path: string;
  bytes: string;
}

/** The bytes of a note file in a receipt. */
export const bytesOf = (state: NoteFile): Buffer => Buffer.from(state.bytes, "base64");

/** One note that an Apply changed: its file before and after. A trash moves the file to trash/. */
export interface AppliedNote {
  id: string;
  before: NoteFile;
  after: NoteFile;
}

/**
 * The receipt of an Apply. An undo needs nothing else: not the store's history, which a sync can
 * squash or rewrite.
 */
export interface Applied {
  /** Random, one for each Apply. The page and `kb audit undo <id>` name it, so an undo takes back exactly that Apply. */
  id: string;
  /** Set for an Apply that the weekly run made by itself. */
  auto?: true;
  /** The time of the Apply, as in its result. */
  at: string;
  /** One more than every receipt that kb kept when it applied, in any scope: the order of Applies across scopes, which `at` cannot give within one second. */
  seq?: number;
  /** Set before the Apply writes its first file, and cleared after its commit. An undo treats a pending receipt as any other. */
  pending?: true;
  notes: AppliedNote[];
  /**
   * The rules that the Apply added to an instruction file, which the store's git does not hold. Each has only its lines,
   * their neighbours and the notes it holds. `written` is set once the file is written: before that, a rule in the file may be the user's.
   * `reused` names the notes whose rule the file held already, not from kb: the undo then knows the file of each one.
   */
  instructions?: { name: string; path: string; created?: true; written?: true; splices: Splice[]; reused?: string[] };
  /** Set by `kb audit undo` when it is done. A second undo then has nothing to take back. */
  undone?: AuditUndone;
  /** Set by an undo that could not finish: what the user must do before the next undo finishes it. A new Apply waits for it. */
  left?: string;
  /** Set with `left`: the command the user runs first, the undo of a newer Apply or this undo again. */
  next?: string;
  /** Set with `left`: the steps that it names. A finished undo of a newer Apply takes its step out of `left` and `next` together. */
  steps?: string[];
}

const FILE = "audits.json";

const DAY_MS = 86_400_000;

/** An audits file of an older kb has one receipt per scope, in `applied`. It becomes the list. */
type Stored = Audit & { applied?: Applied };

/** The audits file, with only the entries that have the shape of an audit. A file that another writer broke reads as empty. */
const readRaw = (store: Store): Record<string, Stored> => {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(store.statePath(FILE), "utf8"));
  } catch {
    return {};
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const ok = (value: unknown): value is Stored => value !== null && typeof value === "object" && typeof (value as Stored).scope === "string" && Array.isArray((value as Stored).items);
  const all = Object.fromEntries(Object.entries(raw).filter(([, value]) => ok(value))) as Record<string, Stored>;
  // A receipt with another shape reads as no receipt, so it cannot stop a session start or the weekly run.
  for (const audit of Object.values(all)) {
    if (audit.receipts !== undefined) audit.receipts = Array.isArray(audit.receipts) ? audit.receipts.filter(isReceipt) : [];
    if (audit.applied !== undefined && !isReceipt(audit.applied)) delete audit.applied;
  }
  return all;
};

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((each) => typeof each === "string");
/**
 * Note bytes that decode as they were written: strict base64 that is not empty. A note file is never empty. The bytes
 * need not be UTF-8: a receipt holds the raw bytes of the file, and a note with a byte that is not UTF-8 must go back as it was.
 */
const isNoteBytes = (bytes: string): boolean => {
  const decoded = Buffer.from(bytes, "base64");
  return decoded.length > 0 && decoded.toString("base64") === bytes;
};
const isFile = (value: unknown): value is NoteFile => isObject(value) && typeof value.path === "string" && typeof value.bytes === "string" && isNoteBytes(value.bytes);
const isSplice = (value: unknown): value is Splice =>
  isObject(value) && isStrings(value.inserted) && [value.rule, value.notes].every((each) => each === undefined || isStrings(each)) && [value.above, value.below].every((each) => each === undefined || typeof each === "string");

/** A receipt that an undo and the trash can read in full. Any other record reads as no receipt. */
const isReceipt = (value: unknown): value is Applied => {
  if (!isObject(value) || typeof value.id !== "string" || typeof value.at !== "string" || !Array.isArray(value.notes)) return false;
  if (!value.notes.every((note) => isObject(note) && typeof note.id === "string" && isFile(note.before) && isFile(note.after))) return false;
  const rules = value.instructions;
  if (rules === undefined) return true;
  return isObject(rules) && typeof rules.name === "string" && typeof rules.path === "string" && Array.isArray(rules.splices) && rules.splices.every(isSplice) && (rules.reused === undefined || isStrings(rules.reused));
};

/** An Apply that stopped half way, or an undo that could not finish: its receipt is the only way back. */
const unfinished = (applied: Applied) => applied.pending === true || applied.left !== undefined;

/**
 * A receipt lives as long as the trash keeps notes (`trashDays`): a note that an undo needs may be in the trash until then.
 * An unfinished one lives until an undo finishes it, and keeps its notes in the trash (heldInTrash).
 */
const expired = (store: Store, applied: Applied) => !unfinished(applied) && Date.parse(applied.at) < Date.now() - store.config().trashDays * DAY_MS;

/**
 * The ids of the notes of the unfinished receipts. The trash keeps every file of such a note until an undo finishes the
 * receipt, by its id: a rename or a sync may give the only copy that the undo can restore another path.
 */
export function heldInTrash(store: Store): Set<string> {
  const held = new Set<string>();
  for (const audit of Object.values(readAll(store))) for (const applied of audit.receipts ?? []) if (unfinished(applied)) for (const note of applied.notes) held.add(note.id);
  return held;
}

/**
 * What the audit of a scope is now, in one string: when it was proposed and applied, and its revision (two proposals can share a second).
 * The weekly run saves its proposal only while this is as it was when the run started.
 */
export const auditBase = (audit: Audit | undefined): string => `${audit?.created ?? ""}|${audit?.result?.at ?? ""}|${audit?.rev ?? ""}`;

/** The audits of this machine, without a receipt that is older than the trash keeps notes. */
export function readAll(store: Store): Record<string, Audit> {
  const all = readRaw(store);
  for (const audit of Object.values(all)) {
    const receipts = [...(audit.receipts ?? []), ...(audit.applied ? [audit.applied] : [])].filter((each) => !expired(store, each));
    delete audit.applied;
    if (receipts.length > 0) audit.receipts = receipts;
    else delete audit.receipts;
  }
  // An unfinished undo of an older kb has its steps only in its text. Its waits come from the receipts as they are now, so
  // the text and the next command never name an undo that finished. The other steps stay as the text gives them.
  for (const audit of Object.values(all)) {
    audit.receipts?.forEach((applied, i) => {
      if (applied.left === undefined || applied.steps !== undefined || applied.undone) return;
      const rest = applied.left
        .replace(/,? then run kb audit undo (\S+ )?again\.$/, "")
        .replace(/(^|, and )run kb audit undo \S+ first(?=, and |$)/g, "")
        .replace(/^, and /, "");
      const waits = laterApplies(all, audit, applied)(applied.notes.map((note) => note.id)).map((other) => waitStep(other.id));
      audit.receipts![i] = { ...applied, ...whatIsLeft(applied.id, [...waits, ...(rest ? [rest] : [])]) };
    });
  }
  return all;
}

/**
 * The Applies after `applied`, in any scope, that are not taken back and wrote one of these notes too, newest first. Each
 * blocks the undo of `applied` for those notes, and the undo of the newest goes first.
 */
export function laterApplies(all: Record<string, Audit>, audit: Audit, applied: Applied): (ids: string[]) => Applied[] {
  const place = audit.receipts!.indexOf(applied);
  const found: { other: Applied; scope: string; i: number }[] = [];
  for (const each of Object.values(all)) {
    (each.receipts ?? []).forEach((other, i) => {
      if (other.undone || other === applied) return;
      if (each === audit ? i > place : newer(other, applied)) found.push({ other, scope: each.scope, i });
    });
  }
  // Receipts of one scope come oldest first.
  found.sort((x, y) => (x.scope === y.scope ? y.i - x.i : newer(x.other, y.other) ? -1 : 1));
  return (ids) => found.filter(({ other }) => other.notes.some((note) => ids.includes(note.id))).map(({ other }) => other);
}

/** The step of an undo that waits for the undo of a newer Apply. */
export const waitStep = (id: string) => `run kb audit undo ${id} first`;

/**
 * What an unfinished undo leaves, from one list of steps: the text, and the command the user runs first. The first newer
 * Apply that the steps wait for goes first, else this undo again.
 */
export function whatIsLeft(id: string, steps: string[]): Pick<Applied, "left" | "next" | "steps"> {
  const first = steps.map((step) => /^run kb audit undo (\S+) first$/.exec(step)?.[1]).find((each) => each !== undefined);
  return { left: `${steps.length > 0 ? `${steps.join(", and ")}, then run` : "run"} kb audit undo ${id} again.`, next: `kb audit undo ${first ?? id}`, steps };
}

/** The receipt `other` was written after `mine`: by its sequence, or by its time for a receipt of an older kb. */
function newer(other: Applied, mine: Applied): boolean {
  if (other.seq !== undefined && mine.seq !== undefined) return other.seq > mine.seq;
  return other.at > mine.at || (other.at === mine.at && other.seq !== undefined && mine.seq === undefined);
}

/** Delete the expired receipts from the audits file, so their note text does not outlive the trash. */
export function dropExpiredReceipts(store: Store): void {
  if (!Object.values(readRaw(store)).some((audit) => audit.applied || audit.receipts?.some((each) => expired(store, each)))) return;
  // The lock keeps an Apply or an undo from writing the file at the same time.
  store.withGitLock(() => writeAll(store, readAll(store)));
}

/** The receipt of the last Apply of an audit. */
export const lastReceipt = (audit: Audit | undefined): Applied | undefined => audit?.receipts?.at(-1);

/** The receipt with this id, in any scope. */
export function findReceipt(all: Record<string, Audit>, id: string): { audit: Audit; applied: Applied } | undefined {
  for (const audit of Object.values(all)) {
    const applied = audit.receipts?.find((each) => each.id === id);
    if (applied) return { audit, applied };
  }
  return undefined;
}

/**
 * Why no new Apply of the scope may start: an Apply that stopped half way, or an undo that could
 * not finish. A new Apply on top would mix its receipt with the open one.
 */
export const blockedBy = (audit: Audit | undefined): string | undefined => blocker(audit)?.why;

/** What blocks the scope, with the command that the user runs first: one receipt gives both. */
export function blocker(audit: Audit | undefined): { why: string; command: string } | undefined {
  for (const each of audit?.receipts ?? []) {
    if (each.left) return { why: `the undo of the Apply ${each.id} of ${audit!.scope} is not finished: ${each.left}`, command: each.next ?? `kb audit undo ${each.id}` };
    if (each.pending) return { why: `the Apply ${each.id} of ${audit!.scope} stopped half way. Run kb audit undo ${each.id} first, then Apply again.`, command: `kb audit undo ${each.id}` };
  }
  return undefined;
}

export function writeAll(store: Store, audits: Record<string, Audit>): void {
  writeAtomic(store.statePath(FILE), `${JSON.stringify(audits, null, 2)}\n`);
}

const OPERATIONS = ["MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply"];

/** Stop when git has a merge, a rebase, a revert or a cherry-pick in progress in the store: it holds files that kb must not touch. */
export function refuseGitBusy(store: Store, what: string): void {
  if (!store.isGitRepo()) return;
  // git gives the path from the store, or a full path in a linked worktree.
  const busy = OPERATIONS.find((name) => existsSync(resolve(store.home, git(store.home, "rev-parse", "--git-path", name).out)));
  if (busy) throw new KbError(`cannot ${what}: git has an operation in progress in the store (${busy}). Finish or abort it, then try again.`);
}

/** True when anything is at `path`, also a link that leads nowhere. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** True when the file at `path` holds these base64 bytes. A file that is gone holds none. */
function sameBytes(path: string, bytes: string): boolean {
  try {
    return readFileSync(path).toString("base64") === bytes;
  } catch {
    return false;
  }
}

/**
 * Take the notes that the Apply did not write out of its result, and list each note that changed under it as skipped.
 * A merge whose keeper changed still moved its partners: they count as trashed.
 */
function leaveOut(result: AuditResult, changed: string[], unwritten: Set<string>): void {
  const out = (id: string) => unwritten.has(id);
  result.rewritten = result.rewritten.filter((id) => !out(id));
  const merged = result.merged.map((each) => ({ ...each, trashed: each.trashed.filter((id) => !out(id)) }));
  result.merged = merged.filter((each) => !out(each.kept));
  result.trashed = [...result.trashed.filter((id) => !out(id)), ...merged.filter((each) => out(each.kept)).flatMap((each) => each.trashed)];
  result.kept = result.kept.filter((id) => !out(id));
  result.checked = result.checked.filter((id) => !out(id));
  result.promoted = result.promoted?.filter((id) => !out(id));
  result.skipped = [...(result.skipped ?? []), ...changed.map((id) => ({ id, why: "it changed while kb applied the audit, so it stays as it is now" }))];
}

/**
 * The line for a pick that kb finished only in part: a note of it changed after kb wrote another. It names each note that
 * kb wrote or skipped, and the undo that takes the written notes back. A pick that wrote nothing gives no line.
 */
function stoppedPart(pick: { pick: AuditPick; note: Note }, mine: AppliedNote[], wrote: AppliedNote[], changed: string[], leaves: Set<AppliedNote>, applyId: string): string | undefined {
  const done = mine.filter((one) => wrote.includes(one));
  if (done.length === 0) return undefined;
  const ids = (list: AppliedNote[]) => list.map((one) => one.id).join(", ");
  const kept = done.filter((one) => !leaves.has(one));
  const trashed = done.filter((one) => leaves.has(one));
  const skipped = mine.filter((one) => !wrote.includes(one));
  const wroteText = [...(kept.length > 0 ? [`wrote ${ids(kept)}`] : []), ...(trashed.length > 0 ? [`moved ${ids(trashed)} to the trash`] : [])].join(" and ");
  const moved = skipped.filter((one) => changed.includes(one.id));
  return [
    `kb finished the ${pick.pick.action} of ${pick.note.id} only in part, because ${ids(moved)} changed while kb applied it.`,
    `kb ${wroteText}.`,
    `kb skipped ${ids(skipped)}, which ${skipped.length === 1 ? "stays as it is" : "stay as they are"} now.`,
    `Run kb audit undo ${applyId} to take back what kb wrote.`,
  ].join(" ");
}

/** Run `fn` under the store's git lock, or stop when another kb command holds it for the whole wait. */
export function underLock<T>(store: Store, what: string, fn: () => T): T {
  const box: { value?: T } = {};
  if (!store.withGitLock(() => ((box.value = fn()), true))) throw new KbError(`cannot ${what}: another kb command holds the store's lock. Try again in a moment.`);
  return box.value as T;
}

/**
 * Run `write` under the store's lock with what `prepare` found before kb took it. `prepare` runs the slow reads, such as the
 * anchor hashes (git and its filters), so no other kb command waits for them. `write` reads the store again under the lock,
 * and returns null when the store changed since `prepare` read it. Then kb lets the lock go and prepares again, at most three times.
 */
export function underLockPrepared<P, T>(store: Store, what: string, prepare: () => P, write: (prepared: P) => T | null): T {
  for (let tries = 0; tries < 3; tries++) {
    const prepared = prepare();
    const done = underLock(store, what, () => write(prepared));
    if (done !== null) return done;
  }
  throw new KbError(`cannot ${what}: the store or the checkout changed while kb read it, three times. Nothing changed. Try again.`);
}

export function readAudit(store: Store, scope: string): Audit | undefined {
  return readAll(store)[scope];
}

/** A hash of the note's raw bytes as kb parsed them. Any edit since the proposal changes it, also one that decodes to the same text. */
const rev = (note: StoredNote): string => createHash("sha256").update(noteBytes(note)).digest("hex").slice(0, 16);

/** A hash of an instruction file's text, as the page's preview read it. */
const textHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The revision of each active note of the scope now: what an agent that starts now reads. */
export const noteRevs = (store: Store, scope: string): Record<string, string> =>
  Object.fromEntries(store.notes().filter((n) => n.scope === scope).map((n) => [n.id, rev(n)]));

/** The state file where a weekly agent's `kb show`, `kb list` and `kb search` record each note they gave it, with its revision. */
export const SEEN_FILE = "audit-auto-seen.jsonl";

/** Records what the weekly agent read. One append per command, so parallel calls of the agent do not race. */
export function recordSeen(store: Store, token: string, notes: StoredNote[]): void {
  if (notes.length > 0) appendFileSync(store.statePath(SEEN_FILE), notes.map((n) => `${JSON.stringify({ token, id: n.id, rev: rev(n) })}\n`).join(""));
}

/** Each note that the run with this token read in a text other than `read` holds: its proposal may not apply to it. */
export function seenOther(store: Store, token: string, read: Record<string, string>): string[] {
  let lines: string[] = [];
  try {
    lines = readFileSync(store.statePath(SEEN_FILE), "utf8").split("\n");
  } catch {
    return [];
  }
  const out = new Set<string>();
  for (const line of lines) {
    try {
      const seen = JSON.parse(line) as { token?: unknown; id?: unknown; rev?: unknown };
      if (seen.token === token && typeof seen.id === "string" && seen.rev !== read[seen.id]) out.add(seen.id);
    } catch {
      // an empty or cut line
    }
  }
  return [...out];
}

/** The notes of the store that are active now, by id. */
export const activeNotes = (store: Store) => new Map(store.notes().map((n) => [n.id, n]));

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
export const live = (item: AuditItem, active: Map<string, StoredNote>) => drift(item, active) === undefined;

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

/**
 * Check the agent's proposal against the store, and save it. It replaces an earlier audit of the
 * scope. `auto` is the token of the automatic run: it saves the proposal only while `may` says yes,
 * under the lock, so a user's proposal or picks of the meantime stay.
 */
export function proposeAudit(store: Store, input: unknown, repo: RepoInfo, auto?: { token: string; may: (old: Audit | undefined) => string | undefined; read?: Record<string, string> }): Audit {
  const raw = input as { items?: unknown } | null;
  if (raw === null || typeof raw !== "object" || !Array.isArray(raw.items)) throw new KbError('kb audit propose reads {"items": [...]}, from --file <path> or on stdin');
  const scope = repo.scope ?? "global";
  const active = activeNotes(store);
  const seen = new Set<string>();
  const items = raw.items.map((value, i): AuditItem => {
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
      // A weekly proposal holds the revisions that its agent read, so a note that the user edited during the run drifts and stays as it is.
      revs: Object.fromEntries([id, ...(others as string[])].map((each) => [each, auto?.read ? (auto.read[each] ?? "unread") : rev(active.get(each)!)])),
    };
  });
  if (items.length === 0) throw new KbError("the audit has no items. Say there is nothing to change instead.");
  // The new audit replaces the old one, but the last Apply can still be taken back. The lock keeps
  // an Apply or an undo from writing its receipt between this read and this write.
  return underLock(store, `save the audit of ${scope}`, () => {
    const all = readAll(store);
    const why = auto?.may(all[scope]);
    if (why) throw new KbError(why);
    const receipts = (all[scope]?.receipts ?? []).filter((each) => !each.undone);
    const audit: Audit = { scope, root: repo.root, head: repo.head, created: nowIso(), rev: newRev(), items, ...(receipts.length > 0 ? { receipts } : {}), ...(auto ? { auto: auto.token } : {}) };
    all[scope] = audit;
    writeAll(store, all);
    return audit;
  });
}

const newRev = () => randomBytes(8).toString("hex");

/** The revision of a proposal. An audits file of an older kb has none, so its time stands in. */
const revOf = (audit: Audit) => audit.rev ?? audit.created;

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
  // An applied audit shows its result, not its cards, so it reads no instruction file: an undo may wait for that file.
  const items = audit.result ? [] : audit.items.filter((item) => ACTIONS.includes(item.action) && live(item, active));
  // A promote card shows the file as it will be when every card before it is accepted, as Apply
  // adds the rules in this order. So two rules in one new section add its heading once. The file is
  // read once, and only when a card needs it.
  const previews = new Map<string, { above: string[]; added: string[]; present?: true }>();
  let file: InstructionsFile | undefined;
  let hash = "";
  const promoting = items.filter((item) => item.action === "promote");
  if (promoting.length > 0) {
    file = instructionsFor(store, audit.scope, audit.root);
    let content = readInstructions(file);
    hash = textHash(content);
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
    hash,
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
    rev: revOf(audit),
    cards,
    // The page counts the hidden notes that this audit can give a line. The limit is characters, so it gets sizes, not places.
    index: { lines: budget.index.lines, hidden: budget.makeRoomFor.length, room: budget.room, others: budget.globalAudit ? 0 : budget.index.hidden - budget.makeRoomFor.length },
    hidden: budget.makeRoomFor.map((id) => ({ id, chars: rows.get(id)!.chars })),
    result: audit.result && withUndo(audit.result, audit.receipts),
  };
}

/** An Apply can be taken back while nobody took it back yet. */
export const canUndo = (applied: Applied | undefined) => applied !== undefined && !applied.undone;

/**
 * The result as the page gets it: with whether its Undo button shows, and what an undo did. A result
 * names the receipt of the Apply that made it, so an Apply that changed nothing shows no Undo for an earlier one.
 */
function withUndo(result: AuditResult, receipts: Applied[] | undefined): AuditResult {
  const applied = result.applyId === undefined ? undefined : receipts?.find((each) => each.id === result.applyId);
  return applied ? { ...result, undoable: canUndo(applied), ...(applied.undone ? { undone: applied.undone } : {}), ...(applied.left ? { left: applied.left } : {}) } : { ...result, undoable: false };
}

/**
 * Make the user's picks, in one commit. Every pick is checked before the first note changes.
 * A pick may only make a change its card allows: the page cannot trash a note that is not on a card.
 * The Apply holds the store's git lock from its first read to its commit, so an undo or another
 * Apply waits for it.
 */
export function applyAudit(store: Store, scope: string, input: unknown): AuditResult {
  const picks = (input as { picks?: unknown } | null)?.picks;
  const ids = Array.isArray(picks) ? picks.filter((pick: AuditPick | null) => pick && ["rewrite", "merge", "keep"].includes(pick.action)).map((pick: AuditPick) => pick.id) : [];
  const hashes = new Map<string, Hashed>();
  return underLockPrepared(
    store,
    `apply the audit of ${scope}`,
    () => hashesBefore(store, scope, ids, hashes),
    (found) => missed(() => applyLocked(store, scope, input, undefined, found)),
  );
}

/** The anchor hashes of a note at the head of an audit, and the head, root and anchors they were found for. */
type Hashed = { key: string; hashes: AnchorHashes | undefined };
const hashKey = (anchors: string[], root: string, head: string) => JSON.stringify([anchors, root, head]);

/** An Apply under the lock needs anchor hashes that kb did not find before the lock. It throws this before its first write. */
class HashMiss extends Error {}

/** The result of an Apply, or null when it needs hashes that kb finds outside the lock first. */
function missed<T>(apply: () => T): T | null {
  try {
    return apply();
  } catch (error) {
    if (error instanceof HashMiss) return null;
    throw error;
  }
}

/**
 * The anchor hashes at the head of the audit for the notes with these ids, found before the lock: git and its
 * filters may be slow, and a filter may change a file, such as the instruction file of a promote, after the Apply checked it.
 * A note whose hashes `found` has for its anchors, root and head costs no second git call.
 */
function hashesBefore(store: Store, scope: string, ids: string[], found: Map<string, Hashed>): Map<string, Hashed> {
  const audit = readAll(store)[scope];
  if (!audit?.root || !audit.head || scope === "global") return found;
  const notes = new Map(store.notes().map((note) => [note.id, note]));
  for (const id of new Set(ids)) {
    const note = notes.get(id);
    if (note?.scope !== audit.scope || note.anchors.length === 0) continue;
    const key = hashKey(note.anchors, audit.root, audit.head);
    if (found.get(id)?.key !== key) found.set(id, { key, hashes: checkedHashes(note.anchors, audit.root, audit.head) });
  }
  return found;
}

/** The actions that the weekly run applies by itself. A trash, a merge and a promote wait for the user (AUTO_WAITS). */
export const AUTO_APPLIES: readonly AuditAction[] = ["keep", "rewrite"];
const AUTO_WAITS: readonly AuditAction[] = ["trash", "merge", "promote"];

/**
 * The automatic Apply of the weekly run: it takes each keep and rewrite, and leaves the trash, merge
 * and promote cards open for the user, as a proposal of their own. It applies only the proposal of
 * the run with this token. A rewrite marks the note (Note.rewritten_by_audit) and keeps a mark of a
 * note that no person read.
 */
export function applyAuto(store: Store, scope: string, token: string): AuditResult {
  const picked = (audit: Audit | undefined) => (audit?.items ?? []).filter((item) => AUTO_APPLIES.includes(item.action));
  const hashes = new Map<string, Hashed>();
  return underLockPrepared(
    store,
    `apply the audit of ${scope}`,
    () => hashesBefore(store, scope, picked(readAll(store)[scope]).map((item) => item.id), hashes),
    (found) => {
      const audit = readAll(store)[scope];
      if (audit?.auto !== token || audit.result) throw new KbError(`the audit of ${scope} changed after the automatic run proposed it`);
      const picks = picked(audit).map((item) => ({ id: item.id, action: item.action }));
      return missed(() => applyLocked(store, scope, { picks }, token, found));
    },
  );
}

function applyLocked(store: Store, scope: string, input: unknown, auto?: string, hashed = new Map<string, Hashed>()): AuditResult {
  refuseGitBusy(store, `apply the audit of ${scope}`);
  const all = readAll(store);
  const audit = all[scope];
  if (!audit) throw new KbError(`no audit for ${scope}`);
  const blocked = blockedBy(audit);
  if (blocked) throw new KbError(blocked);
  if (audit.result) throw new KbError("this audit is applied already. Run /kb:audit again for a new one.");
  const { picks, rev: shown } = (input ?? {}) as { picks?: unknown; rev?: unknown };
  if (!Array.isArray(picks)) throw new KbError('apply takes {"picks": [...]}');
  // The page sends the revision of the proposal it showed. A newer proposal has other cards: the page applies none of them.
  const stale = new StaleApplyError(`the audit of ${scope} changed after this page loaded. Reload the page, and pick again.`);
  if (shown !== undefined && shown !== revOf(audit)) throw stale;
  const items = new Map(audit.items.map((item) => [item.id, item]));
  const active = activeNotes(store);
  const result: AuditResult = { at: nowIso(), rewritten: [], merged: [], trashed: [], kept: [], checked: [], requests: [], promoted: [] };
  const skipped: { id: string; why: string }[] = [];
  // Unique among the receipts that kb keeps, so `kb audit undo <id>` names one Apply.
  const ids = new Set(Object.values(all).flatMap((each) => (each.receipts ?? []).map((applied) => applied.id)));
  let id: string;
  do id = randomBytes(6).toString("hex");
  while (ids.has(id));
  const seq = Math.max(0, ...Object.values(all).flatMap((each) => (each.receipts ?? []).map((applied) => applied.seq ?? 0))) + 1;
  const done = new Set<string>();
  const now = nowIso();
  // The agent read the code at the head of the audit, so the hashes are of the files at that commit, not of the files now.
  // The hashes found before the lock serve while the note, the root and the head are as they were then. Else kb
  // stops here, before its first write, lets the lock go, and finds them again: no git call runs under the lock.
  const hashesOf = (note: StoredNote, root: string, head: string) => {
    if (note.anchors.length === 0) return undefined;
    const found = hashed.get(note.id);
    if (found?.key !== hashKey(note.anchors, root, head)) throw new HashMiss();
    return found.hashes;
  };
  const verifiedAt = (note: StoredNote) =>
    note.scope !== "global" && note.scope === audit.scope && audit.head ? { verified_at_commit: audit.head, anchor_hashes: audit.root ? hashesOf(note, audit.root, audit.head) : undefined } : {};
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
  // The text of the file that the page's hash check passed: the rule goes into these bytes.
  let targetText: string | undefined;
  const promotedTo = () => fileName((target ??= instructionsFor(store, audit.scope, audit.root)));

  const planned = (picks as AuditPick[]).map((pick, i) => {
    if (pick === null || typeof pick !== "object" || typeof pick.id !== "string") throw new KbError(`picks[${i}]: needs an id`);
    const item = items.get(pick.id);
    if (!item) throw new KbError(`picks[${i}]: ${pick.id} is not in this audit`);
    if (done.has(pick.id)) throw new KbError(`picks[${i}]: ${pick.id} is picked twice`);
    done.add(pick.id);
    // A card whose note left or changed after the proposal is left, as the page leaves it: its text
    // could overwrite a newer edit. The other picks go on.
    const changed = drift(item, active);
    if (changed) {
      skipped.push({ id: pick.id, why: changed });
      return null;
    }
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
    // A page approves a rule for the file it showed. The file of the scope may be another one now.
    // It approves the rule for the file's text that it showed too: at the same path, other text may change where the rule lands.
    if (pick.action === "promote" && shown !== undefined) {
      if (pick.file !== shortPath((target ??= instructionsFor(store, audit.scope, audit.root)).path)) throw stale;
      if (pick.fileHash !== textHash((targetText ??= readInstructions(target)))) throw stale;
    }
    // New text reaches the synced store or the instructions file only without a secret in it.
    if (pick.action === "rewrite" || pick.action === "merge") rejectSecrets(text, `the new text of ${note.id}`);
    if (rule !== undefined) rejectSecrets({ rule }, `the rule of ${note.id}`);
    // A keep records the check only when someone looked: the user picked it on the card, or the agent
    // checked the note. A group kept in one key, or a card the user never opened, records nothing.
    // Keep both on a merge card only says the notes differ.
    const checked = pick.action === "keep" && !item.merge && (pick.checked === true || item.checked === true);
    // The note that stays loads where each merged note loaded, so it takes the triggers of all of them.
    const triggers = [...new Set([note, ...partners].flatMap((each) => each.triggers ?? []))];
    // A checked keep, a rewrite and a merge in the page are a person's review, so each also confirms a
    // note that kb wrote by itself, and ends the mark of an automatic rewrite. Any keep in the page
    // ends that mark: a person saw the note. The automatic Apply is no person's review: it confirms
    // nothing, and marks the note it rewrites or merges with its id.
    const confirmed = auto ? {} : { unconfirmed: undefined, unconfirmed_by: undefined, rewritten_by_audit: undefined };
    const rewrote = auto ? { rewritten_by_audit: id } : confirmed;
    const fields: Partial<Note> | null =
      pick.action === "keep" ? (checked ? { last_verified: now, ...verifiedAt(note), ...confirmed } : !auto && note.rewritten_by_audit ? { rewritten_by_audit: undefined } : null)
      : pick.action === "rewrite" ? { ...text, last_verified: now, ...verifiedAt(note), ...rewrote }
      : pick.action === "merge" ? { ...text, last_verified: now, ...verifiedAt(note), ...rewrote, ...(triggers.length > 0 ? { triggers } : {}), supersedes: [...new Set([...(note.supersedes ?? []), ...item.merge!])] }
      : null;
    const moving = pick.action === "promote" ? [note, ...partners] : [];
    // A moved note keeps the lines of its rule, so an undo of any Apply can tell that it still needs them.
    const written = fields ? [next(note, fields, i)] : moving.map((each) => next(each, { promoted_to: promotedTo(), promoted_rule: rule!.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) }, i));
    return { pick, item, note, checked, written, rule, leaving };
  });
  const plan = planned.filter((each) => each !== null);
  if (skipped.length > 0) result.skipped = skipped;

  // Each note as the Apply finds it and as it leaves it. A note is written where its file is, also
  // when a rename gave it a name that is not its id. A trash writes the file as `Store.move` does.
  // A pick that changes no byte (a checked keep in the second of the last check) is no change.
  const rel = (path: string) => relative(store.home, path);
  const notes: AppliedNote[] = [];
  // The pick of each changed note, so the first write of a pick checks every note of it.
  const pickOf = new Map<AppliedNote, (typeof plan)[number]>();
  // The notes that the Apply moves to the trash.
  const leaves = new Set<AppliedNote>();
  // The note that keeps a merge, as the plan writes it, and the ids it superseded before.
  const keepers = new Map<AppliedNote, { note: Note; was: string[] }>();
  let current: (typeof plan)[number];
  // The bytes before are the raw bytes that the plan parsed and checked, not a new read: an edit since then must fail the
  // check before the write. Raw, not the parsed text: a byte that is not UTF-8 is no edit.
  const add = (was: StoredNote, after: NoteFile, leaving = false) => {
    const before = { path: rel(was.path), bytes: noteBytes(was).toString("base64") };
    if (before.path === after.path && before.bytes === after.bytes) return undefined;
    const each = { id: was.id, before, after };
    notes.push(each);
    pickOf.set(each, current);
    if (leaving) leaves.add(each);
    return each;
  };
  const bytes = (note: Note) => Buffer.from(serializeNote(note)).toString("base64");
  // A merge moves its partners to the trash first, and writes the note that keeps it last, so the keeper lists only the partners that moved.
  for (current of plan) {
    const { written, leaving, note: picked } = current;
    for (const note of leaving) {
      const { path: _path, trashed: _trashed, trashed_at: _at, ...rest } = note;
      add(note, { path: rel(store.notePath(note, true)), bytes: bytes({ ...rest, trashed_at: now }) }, true);
    }
    for (const note of written) {
      const each = add(active.get(note.id)!, { path: rel(active.get(note.id)!.path), bytes: bytes(note) });
      if (each && current.pick.action === "merge") keepers.set(each, { note, was: picked.supersedes ?? [] });
    }
  }

  // Every rule goes into the instructions file before the first note changes. A note marked as moved
  // whose rule is not in the file would reach no session at all.
  const promotes = plan.filter((p) => p.pick.action === "promote");
  let rules: { file: InstructionsFile; original: string; content: string } | undefined;
  let instructions: Applied["instructions"];
  if (promotes.length > 0) {
    const file = target!;
    checkWritable(file);
    const original = targetText ?? readInstructions(file);
    let content = original;
    const splices: Splice[] = [];
    // A rule the file holds already is not added again: an Apply that failed after this write and
    // runs again must not add the same lines twice. A rule that an earlier promote of this Apply
    // added holds the notes of this promote too, so an undo leaves it while one of them is still moved to it.
    // A rule that an earlier Apply added, and that no undo took back yet, now holds the notes of this
    // promote too. This receipt gets a copy of its splice, so the undo of the last Apply that needs it takes it out.
    const earlier = Object.values(all)
      .flatMap((each) => each.receipts ?? [])
      .filter((applied) => !applied.undone && applied.instructions?.path === file.path)
      .flatMap((applied) => applied.instructions!.splices.filter((splice) => applied.instructions!.written || splice.carried));
    const carried: Splice[] = [];
    const reused: string[] = [];
    for (const { rule, item, written } of promotes) {
      if (hasRule(content, rule!)) {
        if (hasRule(original, rule!)) {
          const from = earlier.find((splice) => hasRule(splice.inserted.join(""), rule!));
          const ids = written.map((note) => note.id);
          const same = from && carried.find((splice) => splice.inserted === from.inserted);
          if (same) same.notes = [...new Set([...(same.notes ?? []), ...ids])];
          // kb wrote it, so the copy is kb's from the start: also in a receipt that an Apply left pending.
          else if (from) carried.push({ ...from, notes: ids, carried: true });
          // The user's own line: kb takes it out at no undo, but records the file this note's rule is in.
          else reused.push(...ids);
          continue;
        }
        const holders = splices.filter((splice) => hasRule(splice.inserted.join(""), rule!));
        for (const splice of holders.length > 0 ? holders : splices) splice.notes = [...new Set([...(splice.notes ?? []), ...written.map((note) => note.id)])];
        continue;
      }
      const after = insertRule(content, rule!, item.section).content;
      splices.push({ ...spliceOf(content, after), rule: rule!.trim().split(/\r?\n/), notes: written.map((note) => note.id) });
      content = after;
    }
    if (splices.length > 0) rules = { file, original, content };
    if (splices.length > 0 || carried.length > 0 || reused.length > 0) {
      instructions = { name: file.name, path: file.path, ...(file.create && splices.length > 0 ? { created: true as const } : {}), splices: [...carried, ...splices], ...(reused.length > 0 ? { reused } : {}) };
    }
  }

  for (const { pick, item, note, checked, written, leaving } of plan) {
    switch (pick.action) {
      case "rewrite":
        result.rewritten.push(note.id);
        break;
      case "merge":
        result.merged.push({ kept: note.id, trashed: item.merge! });
        break;
      case "trash":
        result.trashed.push(...leaving.map((each) => each.id));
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

  // An Apply that changes no byte adds no receipt.
  const receipts = (audit.receipts = [...(audit.receipts ?? [])]);
  const at = receipts.length;
  if (notes.length > 0 || rules) {
    const applied: Applied = { id, at: result.at, seq, ...(auto ? { auto: true as const } : {}), notes, ...(instructions ? { instructions: { ...instructions, written: true } } : {}) };
    result.applyId = applied.id;
    // The receipt goes first, marked pending. A crash at any later point leaves each file as it was
    // or as the Apply leaves it, and `kb audit undo` puts it back from the receipt.
    receipts[at] = { ...applied, pending: true, ...(instructions ? { instructions } : {}) };
    writeAll(store, all);
    if (rules) {
      // The file must still be the text the rules went into. Else the Apply stops before its first write, and takes its receipt back.
      // A file the plan creates must still be missing: a file the user made since is theirs, and the create writes only where no file is.
      // A write that fails leaves the file as it was, or no file where the plan creates one: the receipt goes too.
      const takeBack = () => {
        receipts.splice(at, 1);
        if (receipts.length === 0) delete audit.receipts;
        writeAll(store, all);
      };
      const stale = () => {
        takeBack();
        return new StaleApplyError(`${shortPath(rules.file.path)} changed while kb applied the audit of ${scope}. Nothing changed. Reload the page, and pick again.`);
      };
      if (rules.file.create ? present(rules.file.path) : readInstructions(rules.file) !== rules.original) throw stale();
      let made: Written;
      try {
        made = writeInstructions(rules.file, rules.content);
      } catch (error) {
        takeBack();
        throw error;
      }
      if (made === "exists") throw stale();
      if (typeof made === "object") {
        takeBack();
        const code = made.linkFailed;
        const why = ["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV"].includes(code) ? "because its folder takes no hard link" : `because the hard link failed with ${code}`;
        throw new StaleApplyError(
          `kb could not create ${shortPath(rules.file.path)} here without risk to a file you save at the same time, ${why}. Nothing changed. Make the file yourself, or leave out the promote, and Apply again.`,
        );
      }
      // The file stays uncommitted until the user commits it: a session start in the repo says so.
      if (scope !== "global" && audit.root) recordRuleFile(store, scope, audit.root, rules.file.path);
      // Only now does the receipt say the rules are kb's. A crash in between leaves them to the user.
      receipts[at] = { ...applied, pending: true };
      writeAll(store, all);
    }
    // A kb command waits for the lock, but a writer outside kb (an editor, a delete by hand) does not.
    // Right before each write the note must still be the file the plan read. Else its change stays.
    const stopped = new Set<(typeof plan)[number]>();
    const checked = new Set<(typeof plan)[number]>();
    const changed: string[] = [];
    const wrote: AppliedNote[] = [];
    for (const each of notes) {
      const { before, after } = each;
      const pick = pickOf.get(each)!;
      if (stopped.has(pick)) continue;
      // The first note of a pick checks every note of it, so a merge never writes the note that keeps it all while a partner it trashes changed.
      if (!checked.has(pick)) {
        checked.add(pick);
        const moved = notes.filter((one) => pickOf.get(one) === pick && !sameBytes(join(store.home, one.before.path), one.before.bytes));
        if (moved.length > 0) {
          stopped.add(pick);
          changed.push(...moved.map((one) => one.id));
          continue;
        }
      }
      // A note can still change between the check of its pick and its own write. Then kb skips that note only. The notes
      // of the pick that kb wrote stay written: no put-back is safe against an editor that writes at the same time. The
      // receipt holds them, and the result names the undo that takes them back.
      if (!sameBytes(join(store.home, before.path), before.bytes)) {
        changed.push(each.id);
        continue;
      }
      // The note that keeps a merge supersedes only the partners that moved to the trash. Its receipt gets those bytes before the write.
      const keeper = keepers.get(each);
      const skipped = keeper ? notes.filter((one) => pickOf.get(one) === pick && leaves.has(one) && !wrote.includes(one)) : [];
      if (keeper && skipped.length > 0) {
        const gone = new Set(skipped.map((one) => one.id));
        const supersedes = [...new Set([...keeper.was, ...pick.item.merge!.filter((id) => !gone.has(id))])];
        each.after = { ...after, bytes: bytes({ ...keeper.note, supersedes: supersedes.length > 0 ? supersedes : undefined }) };
        writeAll(store, all);
        // The keeper can change while the receipt is written. Then it stays as it is now, as for any other note.
        if (!sameBytes(join(store.home, before.path), before.bytes)) {
          changed.push(each.id);
          continue;
        }
      }
      // The new file first, then the old one goes: a crash between the two leaves both, never neither.
      writeAtomic(join(store.home, after.path), bytesOf(each.after));
      store.track(join(store.home, after.path));
      if (before.path !== after.path) {
        rmSync(join(store.home, before.path), { force: true });
        store.track(join(store.home, before.path));
      }
      wrote.push(each);
    }
    if (changed.length > 0) {
      applied.notes = wrote;
      leaveOut(result, changed, new Set(notes.filter((each) => !wrote.includes(each)).map((each) => each.id)));
      const partly = [...new Set(notes.filter((one) => changed.includes(one.id)).map((one) => pickOf.get(one)!))].map((pick) => stoppedPart(pick, notes.filter((one) => pickOf.get(one) === pick), wrote, changed, leaves, applied.id)).filter((line) => line !== undefined);
      if (partly.length > 0) result.stopped = partly;
    }
    afterWrite(store, `kb: ${auto ? "apply the weekly audit" : "apply the audit"} of ${scope}\n\nkb-apply: ${applied.id}`);
    receipts[at] = applied;
  }
  if (receipts.length === 0) delete audit.receipts;
  // The cards that the automatic Apply left wait for the user, as an open proposal.
  const waiting = auto ? audit.items.filter((item) => AUTO_WAITS.includes(item.action) && live(item, activeNotes(store))) : [];
  if (waiting.length > 0) {
    all[scope] = { scope, root: audit.root, head: audit.head, created: audit.created, rev: newRev(), items: waiting, weekly: true, ...(audit.receipts ? { receipts: audit.receipts } : {}) };
  } else {
    audit.result = result;
  }
  writeAll(store, all);
  logWrites(store, "update", [...result.rewritten, ...result.merged.map((m) => m.kept), ...result.promoted!]);
  logWrites(store, "trash", [...result.merged.flatMap((m) => m.trashed), ...result.trashed]);
  logWrites(store, "verify", result.checked);
  return withUndo(result, audit.receipts);
}
