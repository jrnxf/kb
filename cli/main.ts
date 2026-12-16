#!/usr/bin/env bun
// kb: a personal knowledge store for coding agents. Harness-agnostic: flags and stdin only.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { type Args, GLOBAL, USAGE_EXIT, UsageError, parseArgs } from "./args.ts";
import { closest } from "./closest.ts";
import { type ChangedLines, changedLines } from "./anchors.ts";
import { auditBase, blockedBy, openAudits, proposeAudit, readAudit, recordSeen, seenOther } from "./audit.ts";
import { undoAudit, undoText } from "./audit-undo.ts";
import { BASE_ENV, checkWeeklyCommand, costNotice, READ_FILE, RUN_ENV, startRun, TOKEN_ENV, waitRun } from "./audit-run.ts";
import { rememberRepo } from "./repos.ts";
import { buildBudget, buildContext, contextFor, dismissMove, rank } from "./context.ts";
import { REPO_FILES, globalInstructions, ruleTarget } from "./instructions.ts";
import { recordRuleFile } from "./rule-files.ts";
import { MAX_NEIGHBORS, NOT_WRITTEN, type Neighbor, findNeighbors } from "./neighbors.ts";
import { FORGET_WHYS, type ForgetWhy, type Logged, type NoteLog, VERDICTS, type Why, emptyNoteLog, idsWithHistory, lastActivity, logEvent, readLog, saysWorth, sessionOf, setActor, summarize } from "./log.ts";
import { BODY_CHARS, CONFIDENCES, KINDS, KbError, byTrashedAt, type Note, isValidScope, serializeNote, titleId, titleKey, validateNote } from "./note.ts";
import { commitAt, linkedWorktree, resolveRepo } from "./scope.ts";
import { rejectSecrets } from "./secrets.ts";
import { searchNotes } from "./search.ts";
import { DEFAULT_PORT, isKbServer, kbServerAt, linkToRunning, runningPort, serve, storeId } from "./serve.ts";
import { resultGroups } from "./wire.ts";
import { type UnsavedSession, allUnsaved, checkoutKey, forgetUnsaved, isDir, isLive, markSaved, recordRecovered, sameTime, savedAt, unsavedSession, unsavedSessions } from "./session.ts";
import { transcriptOf, workAfter } from "../hooks/transcript.ts";
import { cachedStaleCount, CHANGED_LINES, CHANGED_MARK, changedAsk, changedSinceCheck, changedUnknown, findStale, saveStaleCount } from "./stale.ts";
import { Store, type StoredNote, git, noteText } from "./store.ts";
import { syncFailed, syncNow } from "./sync.ts";
import { ERR_MIN_CHARS, requireTriggers } from "./trigger.ts";
import { CHECK_FIELDS, RECOVER_ENV, checkRunCommand, inRecoveryRun, dropRules, inProgress, knownScopes, placeOf, recordInLedger, runFence, settleSaved, sha256, undoRecovery, waitingRules, withLedgerLock } from "./recovery.ts";
import { version, versionText } from "./version.ts";
import { windowOf } from "./window.ts";
import { findItems, lookFor, renderStatus } from "../hooks/status.ts";
import { asOfTime, checkMove, checkedHashes, clearsAt, closeIds, deleteNotes, deleteProject, emptyTrash, isoTime, CONTENT_FIELDS, createNote, moveNotes, moveScope, noteWarnings, nowIso, requireIdOrPart, restoreProject, revertChange, tidyTrash, recordVerdict, trashProject, updateNote, verifyNotes, NewerNoteError } from "./write.ts";

/** `kb add` exits with this code when it wrote nothing because of close notes: an answer to read, not an error (1). */
const NEIGHBORS_EXIT = 2;

const USAGE = `kb - a personal knowledge store for coding agents

  kb context [--repo .]                  text for a session start: the open work of the repo in short
                                         form, the index, a pointer. No note loads its body there.
                                         1 start in 10 keeps the older form, with whole bodies, so an
                                         audit can compare. --session <id> prints what that session got
  kb add --file <path> [--repo .] [--as-of <ISO time>] [--recovered-from <session-id>] [--auto]
                                         create or update a note from the JSON in a file. Without
                                         --file, the JSON comes from stdin.
                                         --as-of is for a fact learned at an earlier time: the
                                         note is verified then.
                                         --recovered-from: a recovery of that unsaved session writes
                                         it. The note is unconfirmed, low in confidence and verified
                                         when the session ended. kb session undo takes back every
                                         write of the recovery
                                         --auto: kb writes it by itself, and no person read it. The
                                         note is unconfirmed: it is in no index, and loads only at its
                                         trigger or file, and in a search, until a helped verdict or
                                         kb verify from another session. kb status lists the write
                                         with its undo. Refused when this session saved and did
                                         nothing since
  kb show <id> [--check]                 print one note. A part of the id is enough when one note has
                                         it. --check when the read is a check, not a need for the note:
                                         an audit, or a look before an update
  kb search <words> [--scope s] [--trash] [--check]
                                         notes that have every word, in any order, this repo first.
                                         A word also finds its other forms: retry finds retries
  kb list [--scope s] [--trash]          every note with kind and verified date
                                         --scope takes "repo", "global" or a repo id
  kb verdict <${VERDICTS.join("|")}> <id>...
                                         record what a note did for this session: it changed what you
                                         did, it had no bearing, or it was false or misleading.
                                         not-needed is only for a note that a trigger loaded in the
                                         session, never for a note from the session start
  kb trash <id>... | kb restore <id>...  trash retires a note: restore brings it back. A note in the
                                         trash for more than trashDays (30) is deleted for good. A part
                                         of the id is enough when one note has it. kb trash --auto: kb
                                         does it by itself, and kb status lists it with its undo
  kb revert <id> <op>                    write back the exact bytes a note had before kb add --auto
                                         changed it. kb status prints the command. Refused when the
                                         note changed after that. A second run does nothing
  kb delete <id>...                      remove notes for good, active or in the trash. When the user
                                         wants a note gone now. In a git store, the history keeps the file.
                                         Whole ids only
  kb purge                               remove every note in the trash for good
  kb trash --scope <repo id>             move every note of a project to the trash. restore --scope
                                         brings that move back. delete --scope removes the project's
                                         notes for good, and purge --scope only its trash. Each
                                         takes the exact repo id, never "global". Only when the user asks
  kb stale [--repo .]                    notes that may no longer be true, each with a reason: a changed
                                         or missing anchor, no use, an old check, a close note, the
                                         verdicts wrong and not-needed of sessions on any machine, or
                                         loads with no use: a trigger that fired 50 times (loud-trigger)
                                         or an index line shown 200 times (unused-line) since the check
  kb verify <id>... [--repo .]           record that these notes are still true, at HEAD. Run it for a
                                         note marked "changed", after you read the code and the note holds
  kb budget [--repo .]                   what a session start gives of each note: a brief, an index
                                         line, nothing until its trigger, or nothing at all
  kb audit [--repo .] [--no-wait]        start an agent that audits this repo's notes, and print the
                                         page link. Outside any repo, it audits the global notes. A
                                         session start also runs it once a week by itself
                                         (auditEveryDays in local.json, 0 turns it off): it applies
                                         each rewrite and keep, and leaves each trash, merge and
                                         promote for you. The did line names the undo
  kb audit propose --file <path> [--repo .]
                                         save /kb:audit's proposal for the page, from the JSON in a
                                         file. Without --file, the JSON comes from stdin
  kb audit status [--repo .]             where the audit of this scope stands, and the notes the user
                                         sent back for a rewrite
  kb audit undo [<apply-id>] [--repo .]  take back the last Apply of this scope, whoever pressed it, or
                                         the Apply with this id, of any scope. kb keeps each receipt
                                         as long as the trash keeps notes (30 days). A
                                         note still as the Apply left it goes back. A note that changed
                                         since stays, and the undo names it. The rules the Apply added
                                         to an instruction file come out, each only when its lines and
                                         the two lines around them are as the Apply left them, and no
                                         note is still marked as moved to it. A stopped undo finishes
                                         when it runs again. An undo that cannot settle a note or the
                                         file keeps the receipt and says what to fix first
  kb instructions [--repo .]             the instruction files for a rule the user states: the global
                                         one, and the repo's CLAUDE.md and AGENTS.md. The "rules" line
                                         is the repo file a rule goes into
  kb log [--session id] [--since days]   what the log of this machine says of each note: how often a
                                         session got it, opened it and judged it. With --session, the
                                         events of one session in time order. The log keeps 12 months
  kb status [--repo .]                   what kb did by itself since the last session start, and what
                                         waits for the user, each with the one command that does it or
                                         takes it back. With --session, the window that session counted.
                                         The session start gives one line of this: the part that kb did
                                         at every new session, the part that waits at most once per day
                                         for a checkout
  kb session status                      the first step of a save by itself: fails when this session
                                         saved and did nothing since: no prompt, no tool call but kb.
                                         It writes nothing
  kb session save [<session-id>]         record that this session saved its knowledge, and print what
                                         the save wrote: a table of each note and its undo, newest
                                         first, to run from the top.
                                         The id defaults to this session's. A recovery adds
                                         --end <time>, the end it read: a session that ran again
                                         since then is not marked
  kb session list [--repo .]             sessions here that ended with no save, and their transcripts.
                                         Never the session that asks
  kb session list --all-repos            those of every directory, newest first, with the count per
                                         project. Each has its scope, its directory, and if that is gone
  kb session dismiss <session-id>        stop listing one of them, as it holds nothing to save
  kb session undo <session-id>           take back what a recovery of that session wrote: its verdicts
                                         stop counting, the notes it created go to the trash, and the
                                         notes it updated get their old text back. A created note that
                                         changed after the recovery wrote it stays, and kb names it. A
                                         second run does only what is left
  kb rule list                           the rules that recoveries found, which wait for the user's yes
  kb rule resolve --from <session-id>    the user answered for the rules of that session
  kb rule record [--repo .]              after you wrote a rule into the repo's rule file (kb
                                         instructions names it), keep a record on this machine, so a
                                         later session start tells its agent to leave the file out of
                                         unrelated commits until it is committed
  kb scope [--repo .]                    print the scope id of a directory
  kb scope move <old> <new> [--dry-run]  give every note of a scope, also in the trash, a new repo id.
                                         --dry-run is a preview: it writes nothing
  kb scope dismiss <old> <new>           stop kb status from listing the move of <old> to <new>, for a
                                         repo that only shares the name. Nothing else changes
  kb serve [--port n] [--no-open]        the store as a local page: read, edit and trash notes
                                         kb alone in a terminal does the same. Behind a proxy, name it in
                                         KB_SERVE_HOSTS: kb.example.com, or .example.com for every name under it
  kb sync                                commit, pull and push the store. Exits with 1 on a conflict it
                                         cannot merge, and names each file
  kb version                             the commit kb runs from. Also kb --version

Every command accepts --json. The store is ~/.kb, or KB_HOME.
A flag that the command does not take is an error, exit code ${USAGE_EXIT}: nothing ran. After --, every
word is plain text: kb search -- --force.
A read, a write and a verdict each add one line to a log on this machine. The line names the
session: --session <id>, or KB_SESSION, or the id that Claude Code sets for the command.
The log stays on its machine. A small roll-up of it syncs with the store, at most once per day.

The events of the log: start, fire, show, search, write, verdict, unverdict, checkpoint (a kb session
save), and for the end of a session:
  ended      a session ended: the reason, and if a save had run in it
  unsaved    a session that ended with no save is worth a recovery. Once per session
  recover    another session saved its knowledge: the notes it wrote
  forgotten  its record was dropped with no recovery: short, user, aged (7 days, only a session not
             worth a recovery) or gone (no transcript)

kb add reads: {"title", "kind", "body", "scope"?, "id"?, "anchors"?, "triggers"?, "confidence"?, "supersedes"?, "new"?}
  Write the JSON to a file and pass --file <path>. A shell policy can refuse a command that
  holds the JSON in a heredoc. A file always passes.
  scope: "repo" (the default inside a git repo), "global", or the id of a repo that has notes
  kind: ${KINDS.join(" | ")}
  confidence: ${CONFIDENCES.join(" | ")} (default medium)
  anchors: repo-relative paths, or path#symbol. A repo note loads when the agent reads or changes
    a file that an anchor names, or runs a command that names it. kb saves a hash of the code of
    each anchor, and marks the note when that code changes. With path#symbol only the lines of
    the symbol count, so name the symbol when the fact is about one function or key.
  triggers: when the note loads outside the session start, each "<kind>: <text>":
    "cmd: pkill -f"  at a shell command that runs it. The command still runs, and the agent
      gets the note with its result. One simple command of the line must hold the words in
      order, as whole words, the first as its command word. One word that is a common command
      (ls, git, bun, ...) needs a second word.
    "stop: git push --force"  the same match, and kb refuses the command once, with the note
      as the reason. A run 3 seconds later passes. For a command where one run does damage.
    "err: address already in use"  after a tool call that failed with this text in its error.
      At least ${ERR_MIN_CHARS} characters. Case does not count.
  A saved note can come with "warnings": a gotcha or a how-to with no trigger and no anchor, a
  repo note that is not open work with no anchor, open work that a repo session saves with the
  scope "global", and a body over ${BODY_CHARS} characters.
  The note is stored in each case.
  With "id", the note is updated. A new title, body or anchors also counts as a verification.
  New triggers alone do not.
  An update never changes the scope of a note, so leave "scope" out of it.
  With --as-of (a full ISO time with a zone), the verification has that time and the newest commit
  of the repo at that time. An update of a note that was verified after that time changes nothing:
  the result is {"status": "newer", "id", "last_verified"}.
  With --recovered-from, a created or updated note is recorded in that unsaved session, so a second
  recovery of the session sees it. Its confidence is low, it is unconfirmed, and without --as-of it
  is verified at the end of the session. An automatic recovery refuses any other --as-of, and kb
  drops the time and check fields it passes (last_verified, verified_at_commit and the like). Its
  update must change the content of the note (title, body, kind, anchors, triggers, promoted_to
  or supersedes).
  An update with "promoted_to": null ends the mark of a moved note, so sessions get it again.
  Without "id", a note with the same title in the same scope
  is not overwritten: the result is {"status": "exists", "id"}.
  Without "id", kb also compares the words of the new note with the notes of its scope and the
  global notes. When a note is close, nothing is written: the result is {"status": "neighbors",
  "neighbors": [{"id", "scope", "kind", "title", "first_line", "shared", "score"}]}, at most ${MAX_NEIGHBORS}.
  A note named in "supersedes" is never a neighbor: the new note replaces it.
  "shared" names the words both notes have. Read each neighbor with kb show <id> --check. Then pass
  its "id" with no "scope" to update the note that holds the same fact, or "new": true when this is
  a different fact.
  Update a neighbor of another scope only when the fact holds in that scope too: for a global
  note, in every repo. Else pass "new": true.
  With "new": true the note is written, and the result still lists the neighbors.
  Exit codes: 0 for "created", "updated", "exists" and "newer". ${NEIGHBORS_EXIT} for "neighbors": nothing was
  written, and the answer is on stdout as always. 1 for an error.`;

function uniqueId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

// ---- commands: each returns a JSON value and the human text ----

/** `code` is the exit code, 0 when it is left out. */
/** `keep`: lines that print even with --quiet, on stderr, such as the undo of a write by itself. */
type Output = { json: unknown; text: string; code?: number; keep?: string[] };

/** Body lines printed under one note in `kb search`. */
const MAX_HIT_LINES = 3;

function cmdContext(store: Store, args: Args): Output {
  // HOLDBACK: the arm comes from --session alone, so the command prints the new policy unless a session is named.
  const session = args.flags.get("session");
  const result = buildContext(store, String(args.flags.get("repo") ?? "."), typeof session === "string" ? session : undefined);
  const text = result.text.trimEnd();
  // A hook reads stdout, so an empty start stays empty there. A person at a terminal gets one line.
  if (!text && process.stdout.isTTY && !args.flags.has("json") && !args.flags.has("quiet")) console.error(`kb context: no note loads at a session start in ${result.scope ?? "global"}.`);
  return { json: result, text };
}

function cmdScope(store: Store, args: Args): Output {
  if (args.positional[0] === "move") {
    const [, from, to, ...extra] = args.positional;
    if (!from || !to || extra.length > 0) throw new UsageError("usage: kb scope move <old repo id> <new repo id> [--dry-run]");
    const dry = args.flags.has("dry-run");
    // An open audit is keyed to the scope and its cards name note files. Finish or drop it first.
    if (openAudits(store).includes(from)) throw new KbError(`${from} has an audit with picks still open. Finish it on the audit page, then run the move again.`);
    const m = moveScope(store, from, to, dry);
    const what = [`${m.notes.length} ${m.notes.length === 1 ? "note" : "notes"}`, ...(m.trashed.length ? [`${m.trashed.length} in the trash`] : [])].join(" and ");
    const ids = [...m.notes, ...m.trashed.map((id) => `${id} (trash)`)].join(", ");
    return { json: { ...m, dryRun: dry }, text: `${dry ? "preview: would move" : "moved"} ${what} from ${from} to ${to}: ${ids}${dry ? "\nNothing is written. Run it again with no --dry-run to move them." : ""}` };
  }
  if (args.positional[0] === "dismiss") {
    const [, from, to, ...extra] = args.positional;
    if (!from || !to || extra.length > 0) throw new UsageError("usage: kb scope dismiss <old repo id> <new repo id>");
    // The command writes. A preview flag would promise that it does not.
    if (args.flags.has("dry-run")) throw new UsageError("kb scope dismiss writes a small file and has no --dry-run. `kb scope move <old> <new> --dry-run` is the preview of the move.");
    // Both ids are checked as a move checks them, before any write.
    checkMove(store, from, to);
    dismissMove(store, from, to);
    return { json: { from, to, dismissed: true }, text: `kb status no longer lists the move of ${from} to ${to}. The notes did not change.` };
  }
  if (args.positional.length > 0) throw new UsageError("usage: kb scope [--repo .] | kb scope move <old repo id> <new repo id> [--dry-run] | kb scope dismiss <old repo id> <new repo id>");
  const info = resolveRepo(String(args.flags.get("repo") ?? "."), store);
  return { json: info, text: info.scope ?? "global" };
}

/** The JSON a command reads: the file of --file, or stdin. A shell can refuse a heredoc. A file always passes. */
async function inputText(args: Args, command: string): Promise<string> {
  const file = args.flags.get("file");
  // A person at a terminal would wait on stdin with no prompt.
  if (file === undefined && process.stdin.isTTY) throw new UsageError(`kb ${command} reads JSON from --file <path> or from stdin, and stdin is a terminal. Pass --file, or pipe the JSON in.`);
  if (file === undefined) return Bun.stdin.text();
  try {
    return readFileSync(resolve(String(file)), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const why = code === "ENOENT" ? "no such file" : code === "EISDIR" ? "it is a directory" : code === "EACCES" ? "no permission to read it" : (error as Error).message;
    throw new KbError(`cannot read --file ${file}: ${why}`);
  }
}

/** One close note as text: the line of `kb search`, with the kind, then the first line and the shared words. */
const neighborText = (n: Neighbor) => `${n.id} | ${n.scope} | ${n.kind} | ${n.title}\n  ${n.first_line}\n  shared: ${n.shared.join(", ")}`;

const NEIGHBORS_HINT = 'Read each with `kb show <id> --check`. To update the note that holds the same fact, pass its "id" and remove "scope". Pass "new": true when this is a different fact. When a neighbor says the opposite, update it with what is true now.';

/**
 * What the writer does with the close notes. A neighbor of another scope gets its own sentence: an
 * update by id would put a fact about one repo into a note that every repo gets.
 */
function neighborsHint(neighbors: Neighbor[], scope: string): string {
  const elsewhere = neighbors
    .filter((n) => n.scope !== scope)
    .map((n) => `${n.id} is ${n.scope === "global" ? "a global note: update it only when the fact holds in every repo" : `a note of ${n.scope}: update it only when the fact holds in that repo too`}. Else pass "new": true.`);
  return [NEIGHBORS_HINT, ...elsewhere].join(" ");
}

/** Why git found no repo at `dir`, in words: a missing git, a missing or unreadable folder, or no repo. */
function noRepoWhy(dir: string): string {
  if (!git(tmpdir(), "--version").ok) return "kb cannot run git, so it found no git repo";
  try {
    if (!statSync(dir).isDirectory()) return `kb found no git repo at ${dir}, which is not a directory`;
    readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return `kb found no git repo at ${dir}, which ${code === "ENOENT" ? "does not exist" : "it cannot read"}`;
  }
  return `kb found no git repo at ${dir}`;
}

const ADD_INPUT = "kb add reads one JSON object, from --file <path> or on stdin";

/** The JSON of a command's input, or an error that says what is wrong with it. */
function parseInput(text: string, expected: string): unknown {
  if (!text.trim()) throw new KbError(`${expected}. The input is empty.`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new KbError(`${expected}. The input is not valid JSON (${text.length} characters): ${(error as Error).message}`);
  }
}

/**
 * `kb add`. A write of a recovery holds the lock of the recovery lists from its list entry to the
 * note write, so an undo never runs in between.
 */
function cmdAdd(store: Store, args: Args, text: string): Output {
  // With no store, there is no unsaved session, and the write says so.
  if (!args.flags.has("recovered-from") || !store.exists()) return addNote(store, args, text);
  return withLedgerLock(store, () => addNote(store, args, text));
}

function addNote(store: Store, args: Args, text: string): Output {
  const input = parseInput(text, ADD_INPUT) as Record<string, unknown>;
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new KbError(`${ADD_INPUT}. The input is ${Array.isArray(input) ? "an array" : input === null ? "null" : `a ${typeof input}`}.`);

  store.ensure();
  const repo = resolveRepo(String(args.flags.get("repo") ?? "."), store);
  // One clock read, so a time that is cut to now is the same now as `created`.
  const clock = Date.now();
  const now = isoTime(clock);
  // The session a recovery reads. Checked before the write, so a wrong id never passes in silence.
  const flag = args.flags.get("recovered-from");
  const from = typeof flag === "string" ? flag : undefined;
  const mark = from === undefined ? null : unsavedSession(store, from);
  // An automatic run writes only while its runner holds the claim and the mark is the one it read.
  // Its time is the end in that mark: a later mark would give old text a newer time.
  const fenced = inRecoveryRun() ? runFence(store, mark) : undefined;
  if (from !== undefined && !mark) throw new KbError(`no unsaved session ${from}. \`kb session list\` lists them.`);
  // A fact from an earlier time, such as a session recovered later, is verified then and not now.
  const given = args.flags.has("as-of") ? asOfTime(String(args.flags.get("as-of")), clock) : undefined;
  const asOf = fenced !== undefined ? asOfTime(fenced, clock) : (given ?? (mark ? asOfTime(mark.ended, clock) : undefined));
  // A later time would put the old text over a newer check of the note.
  if (fenced !== undefined && given !== undefined && !sameTime(given, asOf!)) {
    throw new KbError(`an automatic recovery writes as of the end of the session, ${fenced}. Pass \`--as-of ${fenced}\` or no --as-of.`);
  }
  // Only kb says when a note was checked. A run's own time fields would undo the fence above.
  if (fenced !== undefined) for (const field of CHECK_FIELDS) delete input[field];
  // A recovery records each write in the old session, so a second recovery does not add it again,
  // and in its list, so `kb session undo` can take the whole recovery back. Both come
  // before the write, with the receipt of it: a command that stops after the write is on the list.
  const recovered = (id: string, change: "created" | "updated", receipt: { op: string } | { sha256: string }) => {
    if (from === undefined) return;
    recordRecovered(store, from, id);
    const run = process.env[RECOVER_ENV];
    recordInLedger(store, from, { id, change, ...receipt, ...(run ? { run } : {}) });
  };
  // --auto: kb writes this note by itself, and no person read it first (Note.unconfirmed). So does a
  // recovery: nobody reads its notes before they are saved, and nobody can check an old conversation
  // against today's code, so its notes are also low in confidence.
  const auto = args.flags.has("auto");
  if (auto) requireNewWork(store, args);
  const unconfirmed = auto || mark !== null;
  // The session that writes it, which cannot confirm the note later.
  const writer = unconfirmed ? sessionOf(args.flags.get("session")) : undefined;
  const active = store.notes();
  const trashed = store.notes({ trashed: true });

  // Update: merge the given fields over the stored note.
  if (typeof input.id === "string") {
    const existing = active.find((n) => n.id === input.id);
    if (!existing) throw new KbError(`no active note with id "${input.id}"`);
    // The neighbor check names a global note for a repo draft. The draft's scope must not send the writer to the trash.
    if (input.scope !== undefined && resolveScopeInput(input.scope, repo.scope) !== existing.scope) {
      throw new KbError(`the note ${existing.id} has the scope "${existing.scope}", and an update keeps it. Remove "scope" from the input to update the note.`);
    }
    // The note was checked after that time. Old text must not go under the newer check, so nothing changes.
    // The write checks again under the lock: a check may land while it waits.
    const newer = (error: NewerNoteError): Output => ({ json: { status: "newer", id: error.id, last_verified: error.lastVerified }, text: error.message });
    if (asOf !== undefined && Date.parse(existing.last_verified) > Date.parse(asOf)) return newer(new NewerNoteError(existing.id, existing.last_verified));
    if (mark) input.confidence = "low";
    // The undo writes the old bytes back, by the receipt that kb saved before the write. A trash
    // would lose the note that was there before. The list of a recovery keeps the operation id.
    // An update of a run that changes no content would only mark the note unconfirmed again.
    const unchanged = fenced === undefined ? undefined : (id: string) => new KbError(`an automatic recovery updates a note only to change its content (${CONTENT_FIELDS.join(", ")}), and this update of ${id} changes none (kb drops ${CHECK_FIELDS.join(", ")}). Nothing changed.`);
    let updated: ReturnType<typeof updateNote>;
    try {
      updated = updateNote(store, input as Record<string, unknown> & { id: string }, repo, asOf, from, unconfirmed ? { auto: { by: writer }, onReceipt: (id, op) => recovered(id, "updated", { op }), unchanged } : {});
    } catch (error) {
      if (error instanceof NewerNoteError) return newer(error);
      throw error;
    }
    // A recovery says what it did in one line for the whole session, not one per note.
    const undo = auto && !mark && updated.op ? logDid(store, `Updated the note "${existing.title}" by itself.`, `kb revert ${updated.id} ${updated.op}`) : [];
    return withLines(added("updated", updated, store.notes().find((n) => n.id === updated.id) ?? existing, repo.scope !== null), undo);
  }

  const scope = resolveScopeInput(input.scope, repo.scope);
  // A scope that no repo resolves to never loads in a session. A typing error must not hide a note there.
  if (scope !== repo.scope && !knownScopes(store).includes(scope)) {
    throw new KbError(`${unknownScope(store, scope)} To start the notes of another repo, pass --repo <its directory>.`);
  }
  if (typeof input.title !== "string" || !input.title.trim()) throw new KbError("invalid note: title: required");
  rejectSecrets({ title: input.title, body: input.body, anchors: input.anchors, triggers: input.triggers }, "the note");
  if (!/[\p{L}\p{N}]/u.test(input.title)) throw new KbError("invalid note: title: needs letters or digits");
  const slug = titleId(input.title);

  // No repo here, so a note with no scope is global, and loads in every repo. An anchor names a
  // file of one repo, so such a note was meant for a repo: it is refused. The refusal comes before the twin check, whose hint would lead to repo anchors on a global note. Any other note is saved.
  const looked = resolve(String(args.flags.get("repo") ?? "."));
  const noRepo = input.scope === undefined && repo.scope === null;
  if (noRepo && Array.isArray(input.anchors) && input.anchors.length > 0) {
    throw new KbError(`${noRepoWhy(looked)}, so this note would be global, and its anchors name files of a repo. Run kb add inside the repo, or pass --repo <its directory>. For a fact of every repo, pass "scope": "global".`);
  }

  // Same normalised title in the same scope: let the caller decide to update.
  const title = titleKey(input.title);
  const twin = active.find((n) => n.scope === scope && (titleKey(n.title) === title || n.id === title));
  if (twin) {
    const hint = `A note with this title is in ${scope}. To update it, pass "id": "${twin.id}" and no "scope".`;
    return { json: { status: "exists", id: twin.id, path: twin.path, hint }, text: `exists ${twin.id}\n${hint}` };
  }

  const raw: Record<string, unknown> = {
    confidence: "medium",
    anchors: [],
    ...input,
    // An id with a history on any machine belongs to a deleted note, or to a note that has not
    // synced here yet: a new note must not inherit its history.
    id: uniqueId(slug, new Set([...[...active, ...trashed].map((n) => n.id), ...idsWithHistory(store)])),
    scope,
    created: now,
    last_verified: asOf ?? now,
  };
  const commit = asOf === undefined ? repo.head : commitAt(repo.root, asOf);
  if (scope !== "global" && repo.scope === scope && commit) raw.verified_at_commit = commit;
  // Only kb writes the hashes: of the files as the writer saw them, or as they were at the time of --as-of.
  raw.anchor_hashes = scope !== "global" && repo.scope === scope && repo.root ? checkedHashes(raw.anchors, repo.root, asOf === undefined ? undefined : commit) : undefined;
  if (input.triggers !== undefined) raw.triggers = requireTriggers(input.triggers);
  // Only kb sets the mark of a note that no person read.
  delete raw.unconfirmed;
  delete raw.unconfirmed_by;
  if (unconfirmed) {
    raw.unconfirmed = true;
    raw.unconfirmed_by = writer;
  }
  if (mark) raw.confidence = "low";
  const note: Note = validateNote(raw);

  // A known fact in other words has another title, so it passes the check above. The writer
  // decides: update the close note, or say with "new" that this is a different fact.
  const close = findNeighbors(active, note);
  // A repo note that is close to a global note never stops the write: it cannot become global.
  const own = close.filter((n) => n.scope === scope || n.scope === "global");
  const neighbors = [...own, ...close.filter((n) => !own.includes(n))].slice(0, MAX_NEIGHBORS);
  const shown = neighbors.map((n) => n.id);
  if (own.length > 0 && input.new !== true) {
    logEvent(store, { ev: "neighbors", title: note.title, neighbors: shown });
    const hint = neighborsHint(neighbors, scope);
    return {
      json: { status: "neighbors", neighbors, hint },
      text: [`neighbors: ${count(neighbors.length, "note is", "notes are")} ${NOT_WRITTEN}`, ...neighbors.map(neighborText), hint].join("\n"),
      // Nothing was written, so a caller that reads only the exit code must not take it for a save.
      code: NEIGHBORS_EXIT,
    };
  }

  // The hash of the exact bytes, so the undo trashes the note only while nobody changed it.
  const path = createNote(store, note, { before: () => recovered(note.id, "created", { sha256: sha256(serializeNote(note)) }), from, shown });
  // The note is new, so the trash takes it back and loses nothing.
  const undo = auto && !mark ? logDid(store, `Saved the new note "${note.title}" by itself.`, `kb trash ${note.id}`) : [];
  const where = noRepo ? [`${noRepoWhy(looked)}, so the note is global: it loads in every repo. That is right for a fact of every repo. For a fact of one repo, trash this note and run kb add inside the repo, or pass --repo <its directory>. Pass "scope": "global" to save a global note with no warning.`] : [];
  return withLines(added("created", { id: note.id, path }, note, repo.scope !== null, neighbors, where), undo);
}

/** The output with more lines after its first line, such as the undo of a write by itself. */
function withLines(output: Output, lines: string[]): Output {
  if (lines.length === 0 || typeof output.text !== "string") return output;
  const [first, ...rest] = output.text.split("\n");
  const json = output.json as { warnings?: string[] };
  const undo = lines.find((line) => line.startsWith("undo: "))?.slice("undo: ".length);
  const warnings = [...(json.warnings ?? []), ...lines.filter((line) => line.startsWith("warning: ")).map((line) => line.slice("warning: ".length))];
  return { ...output, json: { ...json, ...(undo ? { undo } : {}), ...(warnings.length > 0 ? { warnings } : {}) }, text: [first, ...lines, ...rest].join("\n"), keep: [...(output.keep ?? []), ...lines] };
}

/**
 * The time of the last save of `session` when the session did nothing since: no prompt of the
 * user, and no tool call but kb commands and the save skill. Null when there is new work, no save
 * yet, or no transcript to read. A save by itself then has nothing to save.
 */
function savedWithNothingNew(store: Store, session: string | undefined, files: string[] = []): string | null {
  if (!session || !store.exists()) return null;
  const at = savedAt(store, session);
  if (!at) return null;
  const transcript = transcriptOf(session);
  return transcript && workAfter(transcript, at, files) === false ? at : null;
}

const nothingNew = (at: string) => `nothing new since this session saved at ${at}: no prompt and no tool call but kb. A save by itself stops here, writes nothing and says nothing.`;

/** A save by itself writes nothing when the session did nothing since its last save. */
function requireNewWork(store: Store, args: Args): void {
  const file = args.flags.get("file");
  // The draft that this command reads was written by the save, so its write is no new work.
  const files = typeof file === "string" && file !== "" && file !== "-" ? [file, resolve(file)] : [];
  const at = savedWithNothingNew(store, sessionOf(args.flags.get("session")), files);
  if (at !== null) throw new KbError(nothingNew(at));
}

/**
 * One `did` line: kb changed a note by itself, and `command` takes it back. `kb status` and the
 * digest line of the next session start list it. Returns the lines for the output: the undo
 * always, and a warning when the log failed, as then no list holds the undo.
 */
function logDid(store: Store, what: string, command: string): string[] {
  let why: string | undefined;
  const ok = logEvent(store, { ev: "did", kind: "auto", what, command }, undefined, (error) => {
    why = error instanceof Error ? error.message : String(error);
  });
  const undo = `undo: ${command}`;
  return ok ? [undo] : [undo, `warning: kb could not add this change to the log${why ? ` (${why})` : ""}, so kb status and the next session start do not list it. Keep the undo above.`];
}

/** The result of a note that `kb add` saved, with what the writer should look at again. */
function added(status: "created" | "updated", saved: { id: string; path: string }, note: Note, inRepo: boolean, neighbors: Neighbor[] = [], more: string[] = []): Output {
  const warnings = [...more, ...noteWarnings(note, inRepo)];
  const close = neighbors.length > 0;
  return {
    json: { status, ...saved, ...(close ? { neighbors } : {}), ...(warnings.length > 0 ? { warnings } : {}) },
    text: [`${status} ${saved.id}`, ...warnings.map((warning) => `warning: ${warning}`), ...(close ? ["close notes, not changed:", ...neighbors.map(neighborText)] : [])].join("\n"),
  };
}

function resolveScopeInput(value: unknown, repoScope: string | null): string {
  if (value === undefined || value === "repo") {
    if (repoScope) return repoScope;
    if (value === "repo") throw new KbError("scope \"repo\" needs a git repo. Pass --repo, or use \"global\".");
    return "global";
  }
  if (typeof value !== "string" || !isValidScope(value)) throw new KbError("invalid note: scope: must be \"global\", \"repo\" or a repo id");
  return value;
}

function unknownScope(store: Store, scope: string): string {
  return `no notes have the scope "${scope}". Scopes: ${knownScopes(store).join(", ")}.`;
}

/** The --scope filter of search and list. "repo" is the repo of the directory, as in `kb add`. */
function scopeFilter(store: Store, args: Args): string | undefined {
  const value = args.flags.get("scope");
  if (typeof value !== "string") return undefined;
  if (value === "repo") {
    const repo = resolveRepo(String(args.flags.get("repo") ?? "."), store);
    if (!repo.scope) throw new KbError("scope \"repo\" needs a git repo. Pass --repo, or use \"global\".");
    return repo.scope;
  }
  // An answer of "no match" for a scope that does not exist reads as "no such note".
  if (!knownScopes(store).includes(value)) throw new KbError(unknownScope(store, value));
  return value;
}

/** Why the command reads: for a task, or as a check (an audit, a look before an update). */
const whyOf = (args: Args): Why => (args.flags.has("check") ? "check" : "task");

/** `kb show` is one note, so its changed lines may be longer than at a load. */
const SHOW_DIFF_CHARS = 2000;

function cmdShow(store: Store, args: Args): Output {
  const given = args.positional[0];
  if (!given) throw new KbError("usage: kb show <id> [--check]");
  // Ids are long. A part of one is enough to read a note, when only one note has it.
  const note = requireIdOrPart(store, given);
  // A read changes nothing in the store. The log on this machine records it. A look into the
  // trash is marked, so it never counts as activity of the note.
  logEvent(store, { ev: "show", note: note.id, why: whyOf(args), ...(note.trashed ? { trashed: true as const } : {}) });
  seen(store, [note]);
  // The reader is about to act on the note, so this is the moment to say that its files changed.
  // The check is for the repo of the note only: there its hashes and its commit mean something.
  let changed: string[] = [];
  let diff: ChangedLines = { text: "", unknown: [], late: false };
  // An automatic recovery run gets no lines of the repo: a diff can hold a secret, and the run is
  // there to save an old session, not to check notes against today's code.
  if (!note.trashed && note.scope !== "global" && note.anchors.length > 0 && !inRecoveryRun()) {
    const repo = resolveRepo(String(args.flags.get("repo") ?? "."), store, { record: false });
    if (repo.root && repo.scope === note.scope) changed = changedSinceCheck(note, repo.root);
    if (repo.root && changed.length > 0) diff = changedLines(note, changed, repo.root, SHOW_DIFF_CHARS);
  }
  const lines = `${diff.text ? `${CHANGED_LINES}\n${diff.text}\n` : ""}${diff.unknown.length > 0 ? `${changedUnknown(diff.unknown)}\n` : ""}`;
  const mark = changed.length > 0 ? `\n${CHANGED_MARK}${note.verified_at_commit ? ` (${note.verified_at_commit})` : ""}: ${changed.join(", ")}. ${changedAsk("this note", note.id)}\n${lines}` : "";
  const more = { ...(diff.text ? { changed_lines: diff.text } : {}), ...(diff.unknown.length > 0 ? { changed_lines_unknown: diff.unknown } : {}) };
  return { json: changed.length > 0 ? { ...note, changed_since_check: changed, ...more } : note, text: `# ${relative(store.home, note.path)}${mark}\n${noteText(note).trimEnd()}` };
}

function cmdSearch(store: Store, args: Args): Output {
  const query = args.positional.join(" ");
  if (!query) throw new KbError("usage: kb search <words> [--scope s] [--trash] [--check]");
  const scope = scopeFilter(store, args);
  const first = resolveRepo(String(args.flags.get("repo") ?? "."), store).scope ?? undefined;
  const { hits, complete, notes } = searchNotes(store, query, { scope, trash: inTrash(args), first });
  // `hits` counts the notes with every word. The closest notes are not hits, so they have their own field.
  const ids = new Set(hits.map((h) => h.id));
  const found = ids.size;
  seen(store, notes);
  logEvent(store, { ev: "search", query, ...(complete ? { hits: found, complete } : { hits: 0, complete, closest: found }), why: whyOf(args) });
  // One line per note. The body lines that matched follow it, because the title is already there.
  const rows: string[] = [];
  let last = "";
  let shown = 0;
  for (const h of hits) {
    const key = `${h.trashed} ${h.id}`;
    if (key !== last) {
      rows.push(`${h.id}${h.trashed ? " (in the trash)" : ""} | ${h.scope} | ${h.title}`);
      last = key;
      shown = 0;
    }
    if (h.text.startsWith("title:")) continue;
    shown++;
    if (shown <= MAX_HIT_LINES) rows.push(`  ${h.line}: ${h.text}`);
    else if (shown === MAX_HIT_LINES + 1) rows.push("  ...");
  }
  const text = hits.length === 0 ? "no match" : [...(complete ? [] : ["no note has every word. Closest:"]), ...rows].join("\n");
  return { json: hits, text };
}

const inTrash = (args: Args) => args.flags.has("trash");

/** Under the weekly token, records the text of each note that a read gave the agent (autoPropose). */
const seen = (store: Store, notes: StoredNote[]) => {
  const token = process.env[TOKEN_ENV];
  if (token) recordSeen(store, token, notes);
};

function cmdList(store: Store, args: Args): Output {
  const scope = scopeFilter(store, args);
  const trash = inTrash(args);
  const days = store.config().trashDays;
  const found = store.notes({ trashed: trash }).filter((n) => scope === undefined || n.scope === scope);
  // The trash lists the most recently trashed note first.
  const notes = trash ? found.sort(byTrashedAt) : rank(found, lastActivity(store));
  seen(store, notes);
  const rows = notes.map((n) => ({
    id: n.id,
    kind: n.kind,
    scope: n.scope,
    title: n.title,
    last_verified: n.last_verified,
    confidence: n.confidence,
    triggers: n.triggers ?? [],
    promoted_to: n.promoted_to ?? null,
    ...(trash ? { trashed_at: n.trashed_at ?? null, clears_at: n.trashed_at ? clearsAt(n.trashed_at, days) : null } : {}),
  }));
  const width = (key: "id" | "kind" | "scope") => Math.max(key.length, ...rows.map((r) => r[key].length));
  const [wId, wKind, wScope] = [width("id"), width("kind"), width("scope")];
  const line = (id: string, kind: string, scope: string, verified: string, title: string) =>
    `${id.padEnd(wId)}  ${kind.padEnd(wKind)}  ${scope.padEnd(wScope)}  ${verified.padEnd(10)}  ${title}`;
  const text =
    rows.length === 0
      ? trash ? "the trash is empty" : "no notes"
      : [line("id", "kind", "scope", "verified", "title"), ...rows.map((r) => line(r.id, r.kind, r.scope, r.last_verified.slice(0, 10), `${r.title}${r.clears_at ? ` (purges ${r.clears_at.slice(0, 10)})` : ""}`))].join("\n");
  return { json: rows, text };
}

/** `kb verdict`: what a note did for the session that got it. */
function cmdVerdict(store: Store, verdict: string | undefined, ids: string[], session?: string): Output {
  const { notes, unknown, kept } = recordVerdict(store, verdict, ids, session);
  const own = kept.length > 0 ? `\nstill unconfirmed: ${kept.join(", ")}. This session wrote ${kept.length === 1 ? "it" : "them"}, so only another session or a person can confirm ${kept.length === 1 ? "it" : "them"}.` : "";
  const text = `${verdict}: ${notes.join(", ")}${unknown.length > 0 ? `\nunknown ${unknown.join(", ")}` : ""}${own}`;
  return { json: { verdict, notes, unknown, ...(kept.length > 0 ? { unconfirmed: kept } : {}) }, text };
}

/** `kb revert <id> <op>`: write back the exact bytes a note had before kb changed it by itself. */
function cmdRevert(store: Store, args: Args): Output {
  const [id, op] = args.positional;
  if (!id || !op || args.positional.length > 2) throw new KbError("usage: kb revert <id> <op>, as `kb status` prints it");
  const result = revertChange(store, id, op);
  if (result.done) return { json: { reverted: id, op, path: result.path, done: true }, text: `${id} has its text from before ${op} already. Nothing to do.` };
  return { json: { reverted: id, op, path: result.path }, text: `reverted ${id} to its text before ${op}` };
}

/** `kb session undo <session>`: take back what the recovery of one session wrote. */
function cmdUndoRecovery(store: Store, args: Args): Output {
  const [, session, ...extra] = args.positional;
  if (!session || extra.length > 0) throw new UsageError("usage: kb session undo <session-id>, as `kb status` prints it");
  const undo = undoRecovery(store, session);
  const lines = [
    ...(undo.unjudged.length > 0 ? [`took back the verdicts on: ${undo.unjudged.join(", ")}`] : []),
    ...(undo.trashed.length > 0 ? [`moved to the trash: ${undo.trashed.join(", ")} (kb restore <id> brings one back)`] : []),
    ...(undo.reverted.length > 0 ? [`wrote back the old text of: ${undo.reverted.join(", ")}`] : []),
    ...(undo.before.length > 0 ? [`taken back before: ${undo.before.join(", ")}`] : []),
    ...undo.refused.map((r) => `not taken back: ${r.id}: ${r.why}`),
  ];
  const done = undo.refused.length === 0;
  lines.push(done ? `The recovery of ${session} is taken back.` : `The rest of the recovery of ${session} is taken back. A second run tries the notes above again.`);
  return { json: undo, text: lines.join("\n"), ...(done ? {} : { code: 1 }) };
}

/** The --scope of a project command: the exact repo id, with no note ids next to it. */
function projectScope(args: Args, verb: string): string | undefined {
  const scope = args.flags.get("scope");
  if (scope === undefined) return undefined;
  if (typeof scope !== "string" || args.positional.length > 0) throw new KbError(`usage: kb ${verb} --scope <repo id>, with no note ids`);
  return scope;
}

function cmdMove(store: Store, args: Args, toTrash: boolean): Output {
  const verb = toTrash ? "trash" : "restore";
  const scope = projectScope(args, verb);
  // A trash by itself lists one undo per note. A whole project is no breakpoint chore: a person moves it.
  if (scope !== undefined && args.flags.has("auto")) throw new KbError("kb trash --auto takes note ids, not --scope: kb lists one undo for each note it moves by itself. Nothing was moved.");
  if (scope !== undefined) {
    const moved = toTrash ? trashProject(store, scope) : restoreProject(store, scope);
    const count = `${moved.length} ${moved.length === 1 ? "note" : "notes"}`;
    return { json: { scope, [toTrash ? "trashed" : "restored"]: moved }, text: toTrash ? `moved ${count} of ${scope} to the trash: ${moved.join(", ")}` : `restored ${count} of ${scope}: ${moved.join(", ")}` };
  }
  if (args.positional.length === 0) throw new KbError(`usage: kb ${verb} <id>...`);
  if (toTrash && args.flags.has("auto")) requireNewWork(store, args);
  // A part of an id is enough, as in kb show, when only one note it can move has it.
  const given = args.positional.map((word) => ({ word, id: requireIdOrPart(store, word, !toTrash).id }));
  const titles = new Map(given.map((g) => [g.id, store.find(g.id)?.title ?? g.id]));
  const moved = moveNotes(store, given.map((g) => g.id), toTrash);
  // A trash that kb did by itself, such as open work that a session finished. The restore takes it back.
  const undo = toTrash && args.flags.has("auto") ? moved.flatMap((id) => logDid(store, `Moved the note "${titles.get(id)}" to the trash by itself.`, `kb restore ${id}`)) : [];
  // A part of an id moved a note: name the note, so a word that matched more than meant is seen.
  const matched = given.filter((g) => g.word !== g.id);
  const names = given.map((g) => (g.word === g.id ? g.id : `${g.id} (matched ${g.word})`));
  const undos = undo.filter((line) => line.startsWith("undo: ")).map((line) => line.slice("undo: ".length));
  const warnings = undo.filter((line) => line.startsWith("warning: ")).map((line) => line.slice("warning: ".length));
  return { json: { [toTrash ? "trashed" : "restored"]: moved, ...(matched.length > 0 ? { matched: Object.fromEntries(matched.map((g) => [g.word, g.id])) } : {}), ...(undos.length > 0 ? { undo: undos } : {}), ...(warnings.length > 0 ? { warnings } : {}) }, text: [`${toTrash ? "moved to the trash:" : "restored"} ${names.join(", ")}`, ...undo].join("\n"), keep: undo };
}

function cmdPurge(store: Store, args: Args): Output {
  const scope = projectScope(args, "purge");
  if (scope !== undefined && !store.notes({ trashed: true }).some((n) => n.scope === scope)) throw new KbError(`${scope} has no notes in the trash`);
  const deleted = emptyTrash(store, scope);
  return { json: { deleted }, text: deleted.length === 0 ? "the trash is empty" : `deleted ${deleted.join(", ")}` };
}

function cmdDelete(store: Store, args: Args): Output {
  const scope = projectScope(args, "delete");
  if (scope !== undefined) {
    const deleted = deleteProject(store, scope);
    return { json: { scope, deleted }, text: `deleted ${deleted.length} ${deleted.length === 1 ? "note" : "notes"} of ${scope}: ${deleted.join(", ")}` };
  }
  if (args.positional.length === 0) throw new KbError("usage: kb delete <id>...");
  // A delete is for good, so a part of an id is never enough, also when only one note has it.
  let deleted: string[];
  try {
    deleted = deleteNotes(store, args.positional);
  } catch (error) {
    if (!(error instanceof KbError)) throw error;
    throw new KbError(`${error.message}. kb delete removes notes for good, so it takes whole ids only. Nothing was deleted.`);
  }
  return { json: { deleted }, text: `deleted ${deleted.join(", ")}` };
}

function cmdStale(store: Store, args: Args): Output {
  const result = findStale(store, String(args.flags.get("repo") ?? "."));
  saveStaleCount(store, result);
  const text = result.candidates.length === 0 ? "no stale candidates" : result.candidates.map((c) => `${c.id} | ${c.reason} | ${c.detail}`).join("\n");
  return { json: result, text };
}

function cmdVerify(store: Store, args: Args): Output {
  if (args.positional.length === 0) throw new KbError("usage: kb verify <id>... [--repo .]");
  const repo = resolveRepo(String(args.flags.get("repo") ?? "."), store);
  const resolved = () => args.positional.map((given) => {
    let note;
    try {
      note = requireIdOrPart(store, given, false);
    } catch (error) {
      // A part that names no active note may name one in the trash: say so, and not "no note".
      // Two active notes with the part stay an error: the trash is no answer to that.
      if (closeIds(store, given, false).length > 0) throw error;
      try {
        note = requireIdOrPart(store, given, true);
      } catch {
        throw error;
      }
    }
    if (note.trashed) throw new KbError(`${note.id} is in the trash. Restore it first.`);
    if (note.scope !== "global" && note.scope !== repo.scope) throw new KbError(`${note.id} belongs to ${note.scope}. Run kb verify inside that repo, so the commit is recorded.`);
    return note;
  });
  // Two words can name one note. kb reads them again under the lock, so a note changed since this read is written as it is then.
  const find = () => {
    const notes = resolved();
    return notes.filter((note, i) => notes.findIndex((n) => n.id === note.id) === i);
  };
  const { ids, kept, commit } = verifyNotes(store, find, repo, sessionOf(args.flags.get("session")));
  const lines = [...(ids.length > 0 ? [`verified ${ids.join(", ")}`] : []), ...(kept.length > 0 ? [`not verified: ${kept.join(", ")}. This session wrote ${kept.length === 1 ? "it" : "them"} by itself, so only another session or a person can check ${kept.length === 1 ? "it" : "them"}. Nothing was written to ${kept.length === 1 ? "it" : "them"}.`] : [])];
  return { json: { verified: ids, commit, ...(kept.length > 0 ? { unconfirmed: kept } : {}) }, text: lines.join("\n") };
}

function cmdBudget(store: Store, args: Args): Output {
  const b = buildBudget(store, String(args.flags.get("repo") ?? "."));
  const count = (n: number, noun = "note") => `${n} ${noun}${n === 1 ? "" : "s"}`;
  // Repo notes rank first, so the hidden notes are counted by owner: an audit covers one scope only.
  const hidden = [b.index.hiddenRepo > 0 ? count(b.index.hiddenRepo, "repo note") : "", b.index.hiddenGlobal > 0 ? count(b.index.hiddenGlobal, "global note") : ""].filter(Boolean).join(" and ");
  const reach = b.index.hidden === 1 ? "reaches" : "reach";
  // No note loads its body at a session start. Each note is in one of the four rows below.
  const lines = [
    `scope    ${b.scope ?? "global only"}`,
    `context  ${b.context.chars} of ${b.context.budget} characters at a session start`,
    `briefs   ${b.briefs.count} of ${count(b.briefs.open, "open-work note")} here, at most ${b.briefs.limit}: the title, the next step and a pointer. ${b.briefs.chars} of ${b.briefs.budget} characters`,
    `index    ${count(b.index.lines, "line")}, one per other note, in rank order`,
    `trigger  ${count(b.index.triggerOnly, "global note")} with no line: ${b.index.triggerOnly === 1 ? "it loads" : "each loads"} at its cmd, stop or err trigger`,
    `hidden   ${hidden || "0 notes"}`,
  ];
  if (b.globalAudit) {
    // Repo notes rank first, so only global notes are hidden, and they do not fit outside a repo either.
    lines.push(`${hidden} ${reach} no session here, because the global notes do not fit the index. No note of this repo is hidden, and an audit of this repo covers its own notes only.`);
    lines.push("Run /kb:audit outside any repo: the global audit makes room. `kb budget` there lists the candidates.");
  } else if (b.over) {
    lines.push(`${hidden} ${reach} no session, because the index is over its character budget.`);
    // The global notes fit on their own. Here the notes of the repo take their room, so its audit makes room.
    if (b.scope && b.index.hiddenRepo === 0) lines.push("The global notes fit outside a repo. Here the notes of this repo take their room, so room comes from the notes of this repo.");
    if (b.trim.length > 0) lines.push(`Trash or merge first: ${b.trim.map((d) => `${d.id} (${d.reason})`).join(", ")}`);
    if (b.ask.length > 0) lines.push(`Then ask the user, because these are rules: ${b.ask.map((d) => `${d.id} (${d.kind}, ${d.reason})`).join(", ")}`);
    if (b.trim.length === 0 && b.ask.length === 0) lines.push("Nothing to take out: only open work is left.");
  } else lines.push(b.notes.length === 0 ? "no notes load here" : "every note reaches a session: as a brief, as an index line or at its trigger");
  return { json: b, text: lines.join("\n") };
}

function cmdSessionSave(store: Store, args: Args): Output {
  const [, id, ...extra] = args.positional;
  const usage = "usage: kb session save [<session-id>] [--end <time>]. With no id, kb takes KB_SESSION or the id that Claude Code gives the command.";
  if (extra.length > 0) throw new UsageError(usage);
  // With no id, the session is the one that runs the command: Claude Code gives each command its id.
  const session = sessionOf(id);
  if (!session) throw new KbError(usage);
  // The receipt reads the log before the save records its own checkpoint.
  const by = sessionOf(args.flags.get("session")) ?? session;
  const receipt = store.exists() ? saveReceipt(store, by, by === session ? undefined : session) : emptyReceipt();
  // A recovery names the end of the session that it read: the `ended` of `kb-transcript`.
  const read = args.flags.get("end");
  const recovered = settleSaved(store, session, by, read === undefined ? undefined : String(read));
  const rows = receiptRows(receipt);
  return {
    json: { session, recorded: store.exists(), ...(recovered ? { recovered: true } : {}), ...(rows.length > 0 ? { receipt } : {}) },
    text: rows.length > 0 ? table(rows) : "no notes changed",
  };
}

/** The first step of a save by itself: stop at once when nothing happened since the last save. It writes nothing. */
function cmdSessionStatus(store: Store, args: Args): Output {
  const usage = "usage: kb session status. kb takes the session from KB_SESSION or the id that Claude Code gives the command.";
  if (args.positional.length > 1) throw new UsageError(usage);
  const session = sessionOf(undefined);
  if (!session) throw new KbError(usage);
  const at = savedWithNothingNew(store, session);
  if (at !== null) throw new KbError(nothingNew(at));
  return { json: { session, new_work: true }, text: "this session has work since its last save, or no save yet" };
}

/** What one save wrote: the notes of each kind of write, and the commands that take back a write by itself, newest first. */
interface Receipt {
  saved: { id: string; title: string }[];
  updated: { id: string; title: string }[];
  trashed: { id: string; title: string }[];
  deleted: { id: string; title: string }[];
  verified: { id: string; title: string }[];
  undo: string[];
}

const emptyReceipt = (): Receipt => ({ saved: [], updated: [], trashed: [], deleted: [], verified: [], undo: [] });

/**
 * The writes of `by` since its last checkpoint, one line per note. A note that the save added and
 * then changed counts once, as saved. `from` keeps only the writes of a recovery of that session.
 */
function saveReceipt(store: Store, by: string, from?: string): Receipt {
  const events = readLog(store, { session: by });
  const last = events.findLastIndex((e) => e.ev === "checkpoint");
  const since = events.slice(last + 1);
  const ops = new Map<string, Set<string>>();
  const undo: string[] = [];
  for (const e of since) {
    if (e.ev === "did" && from === undefined) undo.push(e.command);
    if (e.ev !== "write" || (from !== undefined && e.from !== from)) continue;
    const seen = ops.get(e.note) ?? new Set<string>();
    seen.add(e.op);
    ops.set(e.note, seen);
  }
  const receipt = emptyReceipt();
  // Newest first: `kb revert` refuses a note that changed after its write, so the undos of one note work only in that order.
  receipt.undo = undo.reverse();
  for (const [id, seen] of ops) {
    const entry = { id, title: store.find(id)?.title ?? id };
    // The last state of the note decides: a note added then trashed is trashed, and a deleted note is gone for good.
    if (seen.has("delete")) receipt.deleted.push(entry);
    else if (seen.has("trash") && !seen.has("restore")) receipt.trashed.push(entry);
    else if (seen.has("add")) receipt.saved.push(entry);
    else if (seen.has("update")) receipt.updated.push(entry);
    else if (seen.has("verify")) receipt.verified.push(entry);
  }
  return receipt;
}

type ReceiptRow = { action: string; id: string; undo: string };

/** The undo command of a write by itself names its note second, and its verb says what the write did. */
const UNDONE: Record<string, string> = { trash: "saved", revert: "updated", restore: "trashed" };

/**
 * One row per write by itself, newest first, so the undos run from the top. A note that the save
 * wrote with no undo (a save that a person typed, or a verify) gets one row with no undo.
 */
function receiptRows(r: Receipt): ReceiptRow[] {
  const rows: ReceiptRow[] = r.undo.map((undo) => {
    const [, verb = "", id = ""] = undo.split(" ");
    return { action: UNDONE[verb] ?? verb, id, undo };
  });
  const covered = new Set(rows.map((row) => row.id));
  const rest = (action: string, notes: { id: string }[]) => notes.filter((n) => !covered.has(n.id)).map((n) => ({ action, id: n.id, undo: "" }));
  return [...rows, ...rest("saved", r.saved), ...rest("updated", r.updated), ...rest("trashed", r.trashed), ...rest("deleted", r.deleted), ...rest("verified", r.verified)];
}

/** The rows as a table in the form psql prints. The undo column shows only when a row has an undo. */
function table(rows: ReceiptRow[]): string {
  const cols: (keyof ReceiptRow)[] = rows.some((row) => row.undo) ? ["action", "id", "undo"] : ["action", "id"];
  const width = cols.map((c) => Math.max(c.length, ...rows.map((row) => row[c].length)));
  const line = (cells: string[]) => cells.map((cell, i) => ` ${cell.padEnd(width[i]!)} `).join("|").trimEnd();
  return [line(cols), width.map((w) => "-".repeat(w + 2)).join("+"), ...rows.map((row) => line(cols.map((c) => row[c])))].join("\n");
}


const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A time of the log in the local time of this machine, for a person to read. */
function localTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Why a record was dropped, in words. */
const FORGOTTEN: Record<ForgetWhy, string> = { short: "too short to recover", user: "the user said so", aged: "aged out after 7 days", gone: "its transcript is gone" };

/** The same in the sum of `kb log`, after a count. */
const FORGOTTEN_AS: Record<ForgetWhy, string> = { short: "too short", user: "by the user", aged: "aged out", gone: "no transcript" };

/** One event of a session as text. An event that a later kb wrote prints its name and its note. */
function eventText(event: Logged): string {
  const e = event as Logged & Record<string, any>;
  const detail = (): string => {
    switch (e.ev) {
      case "start": {
        // A start of an older kb has bodies and no briefs. HOLDBACK: so has a start of the hold-back arm.
        const top = [...(e.briefs ? [count(e.briefs.length, "brief", "briefs")] : []), ...(e.bodies.length > 0 || !e.briefs ? [count(e.bodies.length, "body", "bodies")] : [])];
        return `${e.source}${e.holdback ? " (hold-back)" : ""}: ${top.join(", ")}, ${count(e.index.length, "index line", "index lines")}, ${e.hidden.length} hidden, ${e.chars.total} characters`;
      }
      // A path names the file. A trigger names itself: "cmd: pkill -f".
      case "fire": return e.kind === "path" || !e.kind ? `${e.note} (${e.tool} of ${e.match})` : `${e.note} (${e.tool}, ${e.kind}: ${e.match})`;
      case "show": return `${e.note} (${e.why}${e.trashed ? ", in the trash" : ""})`;
      // A line of an older kb has no `complete`: its `hits` may count the closest notes.
      case "search": return `${JSON.stringify(e.query)}: ${e.complete === false ? `no note has every word, ${count(e.closest ?? 0, "closest note", "closest notes")}` : count(e.hits, "note", "notes")} (${e.why})`;
      case "write": return `${e.op} ${e.note}${e.from ? ` (recovered from ${e.from})` : ""}${Array.isArray(e.neighbors) ? ` (close to ${e.neighbors.join(", ")})` : ""}`;
      case "neighbors": return `${JSON.stringify(e.title)}: not written, close to ${e.neighbors.join(", ")}`;
      case "verdict": return `${e.verdict} ${e.note}${e.recovery ? " (by a recovery)" : ""}`;
      case "unverdict": return `took back ${e.verdict} on ${e.note}`;
      case "ended": return `after ${e.reason}, ${e.checkpoint ? "with a save" : "no save"}`;
      case "unsaved": {
        // A line of an older kb has no measure: it says only that a session ended with no save.
        if (!saysWorth(e)) return `${e.reason ? `after ${e.reason}, ` : ""}no save`;
        const measure = typeof e.prompts === "number" ? `${count(e.prompts, "prompt", "prompts")}, ${count(e.failed ?? 0, "failed tool call", "failed tool calls")}` : "a transcript too large to measure";
        return `worth a recovery: ${measure}${e.reason ? `, ended after ${e.reason}` : ""}`;
      }
      case "recover": return `${count(e.notes.length, "note", "notes")}${e.by ? `, by session ${e.by}` : ""}`;
      case "forgotten": return `${FORGOTTEN[e.why as ForgetWhy] ?? e.why}${e.worth ? ", was worth a recovery" : ""}${e.by ? `, by session ${e.by}` : ""}`;
      default: return typeof e.note === "string" ? e.note : "";
    }
  };
  let text = "";
  try {
    text = detail();
  } catch {
    // a line with a field missing still shows its time and its name
  }
  return `${localTime(e.t)}  ${e.ev.padEnd(10)}  ${text}${e.agent ? `  [agent ${e.agent}]` : ""}`.trimEnd();
}

/**
 * `kb log`: what the log of this machine says of each note. With --session, the events of one
 * session in time order, and the notes it got and has not judged yet. The JSON is what the audit
 * reads: one row per note, with the same fields in both forms.
 */
function cmdLog(store: Store, args: Args): Output {
  const session = args.flags.get("session");
  const sinceDays = args.flags.get("since");
  if (sinceDays !== undefined && !(Number(sinceDays) > 0)) throw new KbError("--since needs a number of days above 0");
  const since = sinceDays === undefined ? undefined : new Date(Date.now() - Number(sinceDays) * 86_400_000);
  const events = readLog(store, { since, session: typeof session === "string" ? session : undefined });
  const { notes: logged, ...totals } = summarize(events);

  const active = new Map(store.notes().map((n) => [n.id, n]));
  const trashed = new Map(store.notes({ trashed: true }).map((n) => [n.id, n]));
  const lastActive = lastActivity(store);
  const row = ({ id, ...counts }: NoteLog) => {
    const note = active.get(id) ?? trashed.get(id);
    // "gone": the note was deleted, or it lives on a machine that has not synced it here.
    return { id, scope: note?.scope ?? null, kind: note?.kind ?? null, state: active.has(id) ? "active" : trashed.has(id) ? "trash" : "gone", ...counts, last_activity: lastActive.get(id) ?? null };
  };
  const head = { since: since ? nowIso(since) : null, ...totals };
  // The records that were dropped with no recovery, by why, and how many of them held something.
  const dropped = FORGET_WHYS.map((why) => [FORGOTTEN_AS[why], totals.forgotten[why]] as const).filter(([, n]) => n > 0);
  const forgotten = `${dropped.reduce((sum, [, n]) => sum + n, 0)} forgotten${dropped.length > 0 ? ` (${dropped.map(([as, n]) => `${n} ${as}`).join(", ")})` : ""}${totals.forgotten.worth > 0 ? `, ${totals.forgotten.worth} of them worth a recovery` : ""}`;
  const period = totals.from ? `${localTime(totals.from)} to ${localTime(totals.to!)}` : "no events";

  if (typeof session === "string") {
    const notes = logged.map(row);
    // The notes the session can judge: it got the body or a brief, opened the note for a task, or a hook named it.
    const got = (n: (typeof notes)[number]) => [n.body > 0 ? "body" : "", n.brief > 0 ? "brief" : "", n.opened.task > 0 ? "opened" : "", n.fired > 0 ? "fired" : ""].filter(Boolean);
    const judged = (n: (typeof notes)[number]) => VERDICTS.some((v) => n.verdicts[v] > 0);
    const unjudged = notes.filter((n) => n.state !== "gone" && got(n).length > 0 && !judged(n));
    const scope = events.find((e) => typeof e.scope === "string" && e.scope)?.scope ?? null;
    const lines = [`session ${session} | ${scope ?? "scope unknown"} | ${period} | ${count(events.length, "event", "events")}`, ...events.map(eventText)];
    if (unjudged.length > 0) lines.push("no verdict yet:", ...unjudged.map((n) => `- ${n.id} | ${got(n).join(", ")} | ${(active.get(n.id) ?? trashed.get(n.id))!.title}`));
    return { json: { session, scope, ...head, notes, unjudged: unjudged.map((n) => n.id), timeline: events }, text: lines.join("\n") };
  }

  // Every active note has a row, so a note that no session got shows as zeros, not as a gap.
  const named = new Set(logged.map((n) => n.id));
  const quiet = [...active.keys()].filter((id) => !named.has(id));
  const notes = [...logged, ...quiet.map(emptyNoteLog)].map(row).sort((a, b) => a.id.localeCompare(b.id));
  const columns = ["body", "brief", "index", "hidden", "opened", "checked", "fired", ...VERDICTS];
  const cells = (n: (typeof notes)[number]) => [n.body, n.brief, n.index, n.hidden, n.opened.task, n.opened.check, n.fired, ...VERDICTS.map((v) => n.verdicts[v])];
  const wId = Math.max(2, ...logged.map((n) => n.id.length));
  const table = (id: string, values: (string | number)[]) => `${id.padEnd(wId)}  ${values.map((v, i) => String(v).padStart(columns[i]!.length)).join("  ")}`;
  const lines = [
    `log  ${period} | ${count(totals.sessions, "session", "sessions")}, ${count(totals.starts, "start", "starts")}, ${count(totals.checkpoints, "save", "saves")} | searches: ${totals.searches.task} for a task, ${totals.searches.check} as a check`,
    // What an audit needs of the ends: how many sessions ended, and what came of their knowledge.
    `ends ${totals.ended.all} ended, ${totals.ended.checkpointed} with a save | ${totals.unsaved} worth a recovery, ${totals.recovered} recovered, ${forgotten}`,
  ];
  if (logged.length > 0) lines.push(table("id", columns), ...notes.filter((n) => named.has(n.id)).map((n) => table(n.id, cells(n))));
  if (quiet.length > 0) lines.push(`${count(quiet.length, "active note has", "active notes have")} no event${since ? " in this time" : ""}.`);
  return { json: { ...head, notes }, text: lines.join("\n") };
}

/** The subcommands of `kb session` and `kb rule`, each with the flags it takes on top of the global ones. */
const SESSION_SUBS: Record<string, string[]> = { status: [], save: ["end"], list: ["all-repos"], dismiss: [], undo: [] };
const RULE_SUBS: Record<string, string[]> = { list: [], resolve: ["from"], record: [] };

/**
 * The subcommand of a group, checked with its own flags. `kb session` parses the flags of every
 * subcommand, so a flag of another one (`kb session list --end`) is an error here, not ignored.
 */
function subOf(group: string, subs: Record<string, string[]>, args: Args): string {
  const sub = args.positional[0];
  const usage = `usage: ${Object.keys(subs).map((name) => `kb ${group} ${name}`).join(" | ")}. \`kb help\` says what each does.`;
  if (sub === undefined || !Object.hasOwn(subs, sub)) {
    const guess = sub === undefined ? [] : closest(sub, Object.keys(subs));
    throw new UsageError(`${sub === undefined ? "" : `unknown command "kb ${group} ${sub}". ${guess.length > 0 ? `Did you mean ${guess.map((k) => `kb ${group} ${k}`).join(" or ")}? ` : ""}`}${usage}`);
  }
  for (const name of args.flags.keys()) {
    if (Object.hasOwn(GLOBAL, name) || subs[sub]!.includes(name)) continue;
    throw new UsageError(`unknown flag --${name} for kb ${group} ${sub}. ${subs[sub]!.length > 0 ? `It takes: ${subs[sub]!.map((k) => `--${k}`).join(", ")}.` : "It takes no flag of its own."} Nothing ran.`);
  }
  return sub;
}

function cmdSession(store: Store, args: Args): Output {
  const sub = subOf("session", SESSION_SUBS, args);
  if (sub === "status") return cmdSessionStatus(store, args);
  if (sub === "save") return cmdSessionSave(store, args);
  if (sub === "undo") return cmdUndoRecovery(store, args);
  // The session that asks is live. It is never in the list, also when its own mark is still there.
  const self = sessionOf(args.flags.get("session"));
  if (sub === "dismiss") {
    const [, id, ...extra] = args.positional;
    if (!id || extra.length > 0) throw new UsageError("usage: kb session dismiss <session-id>");
    const dismissed = store.exists() && forgetUnsaved(store, id, "user", self);
    return { json: { session: id, dismissed }, text: dismissed ? `kb session list no longer lists ${id}` : `no unsaved session ${id}` };
  }
  if (args.positional.length > 1) throw new UsageError("usage: kb session list [--repo .] | kb session list --all-repos");
  // A session that a run of kb recovers now is not listed: two recoveries of it would write each note twice.
  const others = (sessions: UnsavedSession[]) => sessions.filter((s) => s.session !== self && !inProgress(store, s.session));
  const all = args.flags.has("all-repos");
  if (!store.exists()) return { json: [], text: all ? "no unsaved session" : "no unsaved session here" };
  const known = new Set(knownScopes(store));
  if (all) {
    // The newest first: the user sees what just ended. The count per project comes before the list.
    const sessions = others(allUnsaved(store)).reverse().map((s) => ({ ...s, ...placeOf(store, s, known) }));
    if (sessions.length === 0) return { json: [], text: "no unsaved session" };
    const projects = new Map<string, number>();
    for (const s of sessions) projects.set(s.scope ?? "not known", (projects.get(s.scope ?? "not known") ?? 0) + 1);
    const lines = [
      `${count(sessions.length, "unsaved session", "unsaved sessions")} in ${count(projects.size, "project", "projects")}`,
      ...[...projects].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([scope, n]) => `${String(n).padStart(3)}  ${scope}`),
      "",
      ...sessions.map((s) => `${s.session} | ${s.scope ?? "scope not known"} | ended ${s.ended} | ${s.cwd}${s.exists ? "" : " (gone)"}${s.recoverable ? "" : " | not recoverable"}`),
    ];
    return { json: sessions, text: lines.join("\n") };
  }
  const dir = String(args.flags.get("repo") ?? ".");
  const sessions = others(unsavedSessions(store, resolve(dir), resolveRepo(dir, store).root)).map((s) => ({ ...s, ...placeOf(store, s, known) }));
  const text = sessions.map((s) => `${s.session} | ended ${s.ended} | ${s.transcript}`).join("\n") || "no unsaved session here";
  return { json: sessions, text };
}

/** The time that `kb status` may spend to measure the sessions that ended with no save. */
const STATUS_BUDGET_MS = 5000;

/** What kb did by itself since the last session start, and what waits for the user, each with its command. */
function cmdStatus(store: Store, args: Args): Output {
  if (args.positional.length > 0) throw new UsageError("usage: kb status [--repo .]");
  const dir = resolve(String(args.flags.get("repo") ?? "."));
  const repo = resolveRepo(dir, store, { record: false });
  const session = sessionOf(args.flags.get("session"));
  // The window of the session that asks, else the newest of this checkout: what its start counted, whatever ran since.
  const { window, expired } = store.exists() ? windowOf(store, checkoutKey(repo.root, dir), session) : { window: null, expired: false };
  // The session start and this command find the waiting items with one function and the same facts.
  const look = lookFor(store, dir, { session, repo, window, computeStale: true, elsewhere: true, budget: STATUS_BUDGET_MS });
  const items = findItems(look, expired ? ["wait"] : ["wait", "did"]);
  const since = window?.since ?? null;
  return { json: { since, expired, notes: look.notes, items }, text: renderStatus(items, since, { notes: look.notes, expired }) };
}

function openInBrowser(url: string): void {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    Bun.spawn([opener, url], { stdio: ["ignore", "ignore", "ignore"] }).unref();
  } catch {
    // no opener on this machine: the printed address is enough
  }
}

/**
 * Start the page server and stay up until the process is stopped. A store that does not exist yet
 * shows as an empty page, and the first note creates it.
 */
async function cmdServe(store: Store, args: Args, json: boolean): Promise<never> {
  const flag = args.flags.get("port");
  const port = flag === undefined ? DEFAULT_PORT : Number(flag);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new KbError("--port needs a number from 0 to 65535");
  const open = !args.flags.has("no-open") && !json;
  // The link carries the key that lets the page change notes. It is in the fragment, so no server or proxy log sees it.
  let url: string;
  let note = "";
  try {
    url = serve(store, { port }).link;
  } catch (error) {
    if ((error as { code?: string })?.code !== "EADDRINUSE") throw error;
    const running = await kbServerAt(port);
    if (!running) throw new KbError(`port ${port} is in use by another program. Pass --port.`);
    // A kb older than this one does not name its store.
    if (running.store !== undefined && running.store !== storeId(store)) throw new KbError(`port ${port} serves another kb store. Stop that kb serve, or pass --port.`);
    // One server per port is enough: show the one that is already up, with the key it uses.
    const found = await linkToRunning(store, port);
    url = found.link;
    if (!found.keyed) note = `The link has no key, so the page is read only. To change notes, stop that kb serve${running.store === undefined ? " (it is from an older kb)" : ""} and run kb serve again.`;
    if (open) openInBrowser(url);
    console.log(json ? JSON.stringify({ url, started: false, ...(note ? { note } : {}) }, null, 2) : `kb serve is already running at ${url}${note ? `\n${note}` : ""}`);
    process.exit(0);
  }
  console.log(json ? JSON.stringify({ url, started: true }, null, 2) : `kb serve: ${url}
Open this link to read and change notes. Without its key the page is read only.
Press Ctrl+C to stop. \`kb help\` lists the commands.`);
  if (open) openInBrowser(url);
  return new Promise<never>(() => {});
}

/**
 * `kb audit` starts one headless agent that audits this repo, waits for its proposal, and prints the
 * page link. An audit that waits for the user's picks opens as it is. `kb audit propose` saves the
 * agent's proposal for the page. `kb audit status` says where the audit of this repo stands: none,
 * waiting for the user's picks, or applied, with the notes sent back.
 */
async function cmdAudit(store: Store, args: Args, input: () => Promise<string>): Promise<Output> {
  const repo = resolveRepo(String(args.flags.get("repo") ?? "."), store);
  const scope = repo.scope ?? "global";
  // The audit agent itself only asks where the audit stands: it never starts another one.
  const sub = args.positional[0] ?? (process.env[RUN_ENV] ? "status" : undefined);
  if (sub !== undefined && sub !== "propose" && sub !== "status" && sub !== "undo") throw new KbError("usage: kb audit [propose | status | undo [<apply-id>]] [--repo .] [--no-wait]");
  if (sub === "undo") {
    // With an id, the undo takes back that Apply, of any scope: the line of the weekly run names it.
    const id = args.positional[1];
    const outcome = id ? undoAudit(store, null, id) : undoAudit(store, scope);
    return { json: outcome, text: undoText(outcome) };
  }
  // The link goes to the server that is running: the port kb serve recorded, or the default.
  const port = (await runningPort(store)) ?? DEFAULT_PORT;
  // The link carries the key, as the serve link does, so the page can apply the picks.
  const { link: url } = await linkToRunning(store, port, `#audit=${encodeURIComponent(scope)}`);
  const served = () => isKbServer(port);
  const open = async (cards: number, lead: string): Promise<Output> => ({
    json: { scope, status: "open", cards, url, served: await served() },
    text: `${lead}\n${(await served()) ? `open ${url}` : `kb serve is not running. Start it with \`kb serve\`, then open ${url}`}`,
  });
  if (sub === "propose") {
    const proposal = parseInput(await input(), 'kb audit propose reads {"items": [...]}, from --file <path> or on stdin');
    store.ensure();
    const audit = proposeAudit(store, proposal, repo, autoPropose(store, scope));
    return open(audit.items.length, `saved ${audit.items.length} cards for ${scope}`);
  }
  if (sub === undefined) {
    const waiting = readAudit(store, scope);
    if (waiting && !waiting.result && openAudits(store).includes(scope)) return open(waiting.items.length, `the audit of ${scope} waits for your picks`);
    if (repo.root && repo.scope) rememberRepo(store, scope, repo.root);
    let state = startRun(store, scope, repo.root ?? undefined);
    const what = scope === "global" ? "the global notes" : `the notes of ${scope}`;
    if (args.flags.has("no-wait")) return { json: state, text: `an agent audits ${what} now. ${costNotice(store)}\nRun kb audit again to see where it stands. Log: ${state.log}` };
    if (!args.flags.has("json")) process.stderr.write(`an agent audits ${what}. This takes a few minutes.\n${costNotice(store)}\nlog: ${state.log}\n`);
    const notice = state.notice;
    state = { ...(await waitRun(store, scope)), notice };
    // --json reads the cost too, as the text does.
    if (state.status === "proposed") {
      const done = await open(state.cards ?? 0, `the agent proposed ${state.cards} cards for ${scope}`);
      return { ...done, json: { ...(done.json as object), notice } };
    }
    if (state.status === "nothing") return { json: state, text: `the agent found nothing to change in ${scope}${state.said ? `:\n${state.said}` : ""}` };
    throw new KbError(`the audit agent stopped with no proposal${state.reason ? `: ${state.reason}` : ""}. Its last lines:\n${state.said || "(no output)"}\nlog: ${state.log}`);
  }
  const audit = readAudit(store, scope);
  if (!audit) return { json: { scope, status: "none" }, text: `no audit for ${scope}` };
  if (!audit.result) return { json: { scope, status: "open", cards: audit.items.length, created: audit.created, url }, text: `the audit of ${scope} waits for the user's picks: ${url}` };
  const r = audit.result;
  const lines = [`the audit of ${scope} was applied at ${r.at}`, ...resultGroups(r).filter(([, ids]) => ids.length).map(([name, ids]) => `${name}: ${ids.join(", ")}`)];
  if (r.requests.length) lines.push("sent back for a rewrite:", ...r.requests.map((q) => `  ${q.id}: ${q.request}`));
  if (r.stopped?.length) lines.push(...r.stopped);
  return { json: { scope, status: "applied", ...r }, text: lines.join("\n") };
}

/**
 * In the weekly run, the proposal carries the run's token, so the run applies only its own. It is
 * saved only while the audit of the scope is as it was when the run started, and no Apply of the
 * scope waits for an undo: a proposal or picks of the user from the meantime stay.
 */
function autoPropose(store: Store, scope: string): Parameters<typeof proposeAudit>[3] {
  const token = process.env[TOKEN_ENV];
  if (!token) return undefined;
  if (process.env[RUN_ENV] !== scope) throw new KbError(`the weekly run audits ${process.env[RUN_ENV]}, not ${scope}`);
  const base = process.env[BASE_ENV] ?? "";
  // The revisions of the notes when the agent started. The runner wrote them, out of the agent's reach.
  let read: Record<string, string> | undefined;
  try {
    const saved = JSON.parse(readFileSync(store.statePath(READ_FILE), "utf8")) as { token?: unknown; revs?: unknown };
    if (saved?.token === token && saved.revs && typeof saved.revs === "object") read = saved.revs as Record<string, string>;
  } catch {
    // no record
  }
  if (!read) throw new KbError("the weekly run has no record of the notes that its agent read. It proposes nothing.");
  // A note that the agent read in another text has no known base: its picks wait as changed notes.
  for (const id of seenOther(store, token, read)) delete read[id];
  return { token, read, may: (old) => (auditBase(old) !== base ? `the audit of ${scope} changed while the weekly run read the notes. It proposes nothing.` : blockedBy(old)) };
}

function cmdRule(store: Store, args: Args): Output {
  const sub = subOf("rule", RULE_SUBS, args);
  if (sub === "list") {
    if (args.positional.length > 1) throw new UsageError("usage: kb rule list");
    const found = store.exists() ? waitingRules(store) : [];
    const text = found.map((f) => [`${f.session} | ${f.scope ?? "scope not known"} | ended ${f.ended} | ${f.dir ?? "no checkout"}`, ...f.rules.map((rule) => `  - ${rule}`)].join("\n")).join("\n") || "no rule waits for you";
    return { json: found, text };
  }
  if (sub === "resolve") {
    const from = args.flags.get("from");
    if (typeof from !== "string" || !from || args.positional.length > 1) throw new UsageError("usage: kb rule resolve --from <session-id>");
    const dropped = store.exists() && dropRules(store, from);
    return { json: { session: from, dropped }, text: dropped ? `resolved the rules of ${from}` : `no rules of ${from} wait` };
  }
  // record: the note and save skills run it after they wrote a rule into the repo's rule file.
  if (args.positional.length > 1) throw new UsageError("usage: kb rule record [--repo .]");
  const repo = resolveRepo(String(args.flags.get("repo") ?? "."), store);
  if (!repo.root) throw new KbError("no record: this directory is not in a git repo. Pass the repo with --repo.");
  const target = ruleTarget(repo.root);
  // A file that leads out of the repo is not one that a commit of the repo sweeps in.
  if (target.outside) return { json: { recorded: false, path: target.path, outside: true }, text: `no record: ${target.path} is outside the repo` };
  const recorded = recordRuleFile(store, repo.scope, repo.root, target.path);
  return {
    json: { recorded, path: target.path },
    text: recorded ? `${target.path} is on record: a new session in this repo is told to leave it out of unrelated commits until it is committed` : `no record: ${target.path} is not there`,
  };
}

/** Where a rule the user states goes. The note skill writes it there, never to kb. */
function cmdInstructions(store: Store, args: Args): Output {
  const repo = resolveRepo(String(args.flags.get("repo") ?? "."), store);
  let global: { file: string; path: string; link: boolean } | { file: string; error: string };
  try {
    const found = globalInstructions(store);
    global = { file: found.name, path: found.path, link: found.link };
  } catch (error) {
    global = { file: store.config().globalInstructions, error: (error as Error).message };
  }
  const files = repo.root ? REPO_FILES.map((name) => ({ file: name, path: join(repo.root!, name), exists: existsSync(join(repo.root!, name)) })) : [];
  const lines = [`global  ${"path" in global ? `${global.path}${global.link ? ` (${global.file} links here)` : ""}` : global.error}`];
  if (repo.root) for (const f of files) lines.push(`repo    ${f.path}${f.exists ? "" : " (does not exist yet)"}`);
  else lines.push("repo    none: this directory is not in a git repo");
  let target: ReturnType<typeof ruleTarget> | { error: string } | undefined;
  if (repo.root) {
    try {
      target = ruleTarget(repo.root);
    } catch (error) {
      target = { error: (error as Error).message };
    }
    lines.push(`rules   ${"path" in target ? `${target.path}${target.outside ? " (outside the repo)" : ""}` : target.error}`);
  }
  return { json: { global, repo: repo.root ? { scope: repo.scope, root: repo.root, linkedWorktree: linkedWorktree(repo.root), target, files } : null }, text: lines.join("\n") };
}

function cmdSync(store: Store): Output {
  const result = syncNow(store);
  const ok = !syncFailed(result);
  return { json: { ok, ...result }, text: `${result.status}: ${result.detail}`, code: ok ? 0 : 1 };
}

/** Each command that runs, by name. The words that print the help or the version are in main(). */
const HANDLERS: Record<string, (store: Store, args: Args, json: boolean) => Output | Promise<Output>> = {
  context: cmdContext,
  scope: cmdScope,
  add: async (store, args) => cmdAdd(store, args, await inputText(args, "add")),
  show: cmdShow,
  search: cmdSearch,
  list: cmdList,
  verdict: (store, args) => cmdVerdict(store, args.positional[0], args.positional.slice(1), sessionOf(args.flags.get("session"))),
  log: cmdLog,
  trash: (store, args) => cmdMove(store, args, true),
  restore: (store, args) => cmdMove(store, args, false),
  delete: cmdDelete,
  purge: cmdPurge,
  stale: cmdStale,
  verify: cmdVerify,
  revert: cmdRevert,
  budget: cmdBudget,
  instructions: cmdInstructions,
  session: cmdSession,
  rule: cmdRule,
  status: cmdStatus,
  serve: cmdServe,
  audit: (store, args) => cmdAudit(store, args, () => inputText(args, "audit propose")),
  sync: (store) => cmdSync(store),
};

/** Commands of older versions that are gone, with what to say of each. */
const REMOVED_COMMANDS: Record<string, string> = {
  checkpointed: "It is now `kb session save`.",
  saved: "It is now `kb session save`, and `kb saved --check` is now `kb session status`.",
  unsaved: "It is now `kb session list` (--all is --all-repos), `kb session dismiss <id>` (was --forget), `kb rule list` (was --rules) and `kb rule resolve --from <id>` (was --rules-done).",
  "empty-trash": "It is now `kb purge`.",
  use: "It is gone: kb keeps no use counts. Run `kb help`.",
};

const INFO_COMMANDS = ["help", "--help", "-h", "version", "--version"];

async function main(): Promise<number> {
  let json = false;
  try {
    const [command, ...rest] = process.argv.slice(2);
    // Until the flags parse, only a --json before "--" counts: it is the flag, and not a word to search for.
    const end = rest.indexOf("--");
    json = (end < 0 ? rest : rest.slice(0, end)).includes("--json");
    // The flags are checked against the command, so an unknown command is named first.
    if (command !== undefined && !Object.hasOwn(HANDLERS, command) && !INFO_COMMANDS.includes(command)) {
      const gone = Object.hasOwn(REMOVED_COMMANDS, command) ? REMOVED_COMMANDS[command] : undefined;
      const guess = gone ? [] : closest(command, [...Object.keys(HANDLERS), "help", "version"]);
      const hint = guess.length > 0 ? `Did you mean ${guess.map((k) => `kb ${k}`).join(" or ")}? ` : "";
      throw new UsageError(`unknown command "${command}". ${gone ?? `${hint}Run \`kb help\`.`}`);
    }
    const args = parseArgs(rest, command);
    json = args.flags.has("json");
    // Inside an automatic recovery run, kb holds the run to its own limits, whatever it passes.
    checkRunCommand(command, args.flags);
    // In the weekly audit run, `kb audit propose` is the agent's only write.
    checkWeeklyCommand(command, args.positional);
    const store = new Store();
    // A note whose time in the trash is up is gone before any command reads the store. Not in the weekly run: its
    // commands read the store, and its one write is its proposal, so no step of its commands deletes a note or a receipt.
    if (command && store.exists() && !INFO_COMMANDS.includes(command) && !args.flags.has("help") && !process.env[TOKEN_ENV]) {
      // Housekeeping must never stop the command, above all a restore or a delete.
      try {
        tidyTrash(store);
      } catch (error) {
        console.error(`kb: the trash was not cleared: ${(error as Error).message}`);
      }
    }
    // Each event of the command names the session that runs it. The scope takes a git call, so it
    // waits for the first event. The page server runs for hours and serves the user, so it names none.
    // The trash above is cleared for nobody, so its events come before this.
    if (command && command !== "serve") {
      let who: { session?: string; scope: string } | undefined;
      setActor(() => (who ??= { session: sessionOf(args.flags.get("session")), scope: resolveRepo(String(args.flags.get("repo") ?? "."), store, { record: false }).scope ?? "global" }));
    }
    // A person who types only `kb` in a terminal wants to see the notes. A script gets the help.
    if (!command && process.stdout.isTTY) await cmdServe(store, args, json);
    if (!command || command === "help" || command === "--help" || command === "-h" || args.flags.has("help")) {
      console.log(USAGE);
      return 0;
    }
    if (command === "version" || command === "--version") {
      const v = version();
      console.log(json ? JSON.stringify(v, null, 2) : versionText(v));
      return 0;
    }
    const out = await HANDLERS[command]!(store, args, json);
    if (json) console.log(JSON.stringify(out.json, null, 2));
    else if (out.text && !args.flags.has("quiet")) console.log(out.text);
    // --quiet hides the report, but never the only undo of a write by itself.
    else if (args.flags.has("quiet") && out.keep && out.keep.length > 0) console.error(out.keep.join("\n"));
    return out.code ?? 0;
  } catch (error) {
    const message = error instanceof KbError ? error.message : `kb failed: ${(error as Error)?.message ?? error}`;
    if (json) console.log(JSON.stringify({ error: message }));
    else console.error(message);
    return error instanceof UsageError ? USAGE_EXIT : 1;
  }
}

process.exit(await main());
