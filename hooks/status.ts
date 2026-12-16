// What kb did by itself, and what waits for the user. The one place that knows every such item.
// `kb status` lists them all. The session start turns them into one digest line.
//
// To add an item, add a `Kind` to KINDS. A kind finds its items and says for each the one command
// that does the work, or takes it back. Nothing else changes: the list and the line both read KINDS.
//
// An item is a fact for the user. No item is a sentence that the agent is asked to say.

import { blocker, openAudits, readAudit } from "../cli/audit.ts";
import { type ContextResult, contextFor, movedFor } from "../cli/context.ts";
import { readSpanChecked } from "../cli/log.ts";
import { lostRules } from "../cli/promoted.ts";
import { candidates, givenUpSessions, unrecoverable, waitingRules, worthIt } from "../cli/recovery.ts";
import { localDate } from "../cli/note.ts";
import { type RepoInfo, resolveRepo } from "../cli/scope.ts";
import { type UnsavedSession, allUnsaved, compactedSessions, endedHere } from "../cli/session.ts";
import { cachedStaleCount, findStale } from "../cli/stale.ts";
import type { Store } from "../cli/store.ts";
import type { Window } from "../cli/window.ts";
import { clearsAt } from "../cli/write.ts";
import { FAILURES, failedOut, readState as readAutoState } from "./audit-auto.ts";
import { autoMemoryState, memoryFix } from "./auto-memory.ts";
import { ELSEWHERE_FLOOR, lostSessions } from "./unsaved-notice.ts";

/** `wait`: the user must act. `did`: kb acted, and the user may take it back. */
export type Part = "wait" | "did";

export interface Item {
  /** The kind that found it, so a caller can group or skip it. */
  kind: string;
  part: Part;
  /** One plain sentence. */
  what: string;
  /** The one command that does the work (`wait`) or takes it back (`did`). */
  command: string;
  /** For a recovery by itself: how many notes it wrote. */
  notes?: number;
}

/** What a kind may read. The caller gives the parts that it already has, so no work runs twice. */
export interface Look {
  store: Store;
  cwd: string;
  repo: RepoInfo;
  /** The session that runs. It is live, so it is never one of the sessions to recover. */
  session?: string;
  env?: Record<string, string | undefined>;
  /** The directory whose Claude Code settings count. */
  projectDir: string;
  /** The context of this scope as a new policy gives it. Lazy: only a kind that needs it pays for it. */
  context: () => ContextResult;
  /**
   * Notes that may be stale in this scope, or null when not known. `counted` says when: "cached" is
   * the count of today and this commit, which a session start also reads, "now" is a count that
   * only `kb status` makes, when the cache is old.
   */
  staleNotes: () => { notes: number; counted: "cached" | "now" } | null;
  /**
   * The marks of the sessions that ended with no checkpoint, read once. Every kind that sorts
   * sessions uses this one read, so a session that ends while the items are found is in one kind.
   */
  unsaved: () => UnsavedSession[];
  /** Measure the sessions of other directories too. A session start leaves them out when its line cannot come. */
  elsewhere?: boolean;
  /** The time, in ms, that the measure of unsaved sessions may take. */
  budget?: number;
  /** The stretch of the event log that `did` items count, or null for none. See cli/window.ts. */
  window: Window | null;
  /** Plain sentences about what the items cannot tell, filled in by the kinds while they find items. */
  notes: string[];
}

export interface Kind {
  id: string;
  part: Part;
  find(look: Look): Item[];
}

/** More stale notes than this make an item. Fewer are not worth the user's time. */
export const STALE_ABOVE = 5;

const count = (n: number, noun: string, nouns = `${noun}s`) => `${n} ${n === 1 ? noun : nouns}`;

/**
 * The look that the session start and `kb status` both use, so that the two see one set of facts:
 * the same project folder for the settings, the same stale rule and the same marks. The project
 * folder is the one Claude Code names, else the root of the repo, else the directory.
 * `computeStale`: when no fresh count is cached, compute it. A session start cannot: it runs git
 * once per commit, so it takes the cached count of today and this commit, or none.
 */
export function lookFor(store: Store, cwd: string, o: { session?: string; env?: Record<string, string | undefined>; window: Window | null; computeStale: boolean; context?: ContextResult; repo?: RepoInfo; elsewhere?: boolean; budget?: number }): Look {
  const env = o.env ?? process.env;
  const repo = o.repo ?? resolveRepo(cwd, store, { record: false });
  let marks: UnsavedSession[] | undefined;
  return {
    store,
    cwd,
    repo,
    session: o.session,
    env,
    projectDir: env.CLAUDE_PROJECT_DIR || repo.root || cwd,
    context: () => o.context ?? contextFor(store, repo.scope, repo.root),
    staleNotes: () => {
      if (!store.exists()) return null;
      const cached = cachedStaleCount(store, repo.scope, repo.head);
      // One rule of freshness for both: today and this commit. Only `kb status` may count anew.
      if (cached?.fresh) return { notes: cached.notes, counted: "cached" };
      return o.computeStale ? { notes: findStale(store, cwd).notes, counted: "now" } : null;
    },
    unsaved: () => (marks ??= allUnsaved(store)),
    elsewhere: o.elsewhere,
    budget: o.budget,
    window: o.window,
    notes: [],
  };
}

const compacted: Kind = {
  id: "compacted",
  part: "wait",
  find({ store, cwd, repo, unsaved }) {
    const here = endedHere(cwd, repo.root);
    const n = compactedSessions(store, new Set(unsaved().map((entry) => entry.session))).filter(here).length;
    return n === 0 ? [] : [{ kind: "compacted", part: "wait", what: `${count(n, "session")} here ${n === 1 ? "was" : "were"} compacted with no /kb:save after. What came before lives only in the summary.`, command: "/kb:save, in that session" }];
  },
};

/**
 * The sessions that ended with no /kb:save. While a session start recovers them by itself
 * (recoverPerDay above 0), none waits for the user: only one whose recovery failed does (`recoverFailed`).
 */
const unsaved: Kind = {
  id: "unsaved",
  part: "wait",
  find({ store, cwd, repo, session, elsewhere, budget, unsaved }) {
    if (store.config().recoverPerDay > 0) return [];
    const lost = lostSessions(store, cwd, repo.root, { session, elsewhere, budget, entries: unsaved() });
    const items: Item[] = [];
    if (lost.here > 0) items.push({ kind: "unsaved", part: "wait", what: `${count(lost.here, "earlier session")} here ended with no /kb:save.`, command: "/kb:recover (/kb:recover dismiss drops the record)" });
    if (lost.elsewhere >= ELSEWHERE_FLOOR) items.push({ kind: "unsaved", part: "wait", what: `${lost.elsewhere} sessions in other directories ended with no /kb:save.`, command: "/kb:recover all" });
    return items;
  },
};

/** Sessions that the recovery by itself failed on too often, one item per error. kb does not try them again by itself. */
const recoverFailed: Kind = {
  id: "recover-failed",
  part: "wait",
  find({ store, session, unsaved }) {
    const byError = new Map<string, number>();
    for (const { error } of givenUpSessions(store, unsaved().filter((entry) => entry.session !== session))) byError.set(error, (byError.get(error) ?? 0) + 1);
    return [...byError].map(([error, n]) => ({ kind: "recover-failed", part: "wait", what: `kb could not recover ${count(n, "past session")} by itself: ${error}`, command: "/kb:recover all" }));
  },
};

/** Sessions worth a recovery that the recovery by itself skips: their folder and repo are gone, so nothing can save them. */
const unrecoverableKind: Kind = {
  id: "unrecoverable",
  part: "wait",
  find({ store, session, unsaved }) {
    if (store.config().recoverPerDay <= 0) return [];
    return unrecoverable(store, candidates(store, unsaved(), session).filter(worthIt)).map((entry) => ({ kind: "unrecoverable", part: "wait", what: `kb cannot save session ${entry.session}: its folder and repo are gone.`, command: `/kb:recover dismiss ${entry.session}` }));
  },
};

/** Rules that a recovery found in a past session. A rule goes to an instruction file only with the user's yes. */
const recoverRules: Kind = {
  id: "recover-rules",
  part: "wait",
  find({ store }) {
    const found = waitingRules(store);
    const n = found.reduce((sum, f) => sum + f.rules.length, 0);
    return n === 0 ? [] : [{ kind: "recover-rules", part: "wait", what: `${count(n, "rule")} from ${count(found.length, "past session")} ${n === 1 ? "waits" : "wait"} for your yes before kb writes ${n === 1 ? "it" : "them"} to an instruction file.`, command: "/kb:recover rules" }];
  },
};

/**
 * The cards of an audit that wait for the user's picks: a proposal of the user, or the trash, merge and promote cards that the
 * weekly run left. One line for this scope, and one for the global notes, which a session in a repo loads too.
 */
const auditOpen: Kind = {
  id: "audit-open",
  part: "wait",
  find({ store, repo }) {
    const open = openAudits(store);
    return [...new Set([repo.scope ?? "global", "global"])].flatMap((scope) => {
      const audit = readAudit(store, scope);
      if (!audit || audit.result || !open.includes(scope)) return [];
      const n = audit.items.length;
      const of = (action: string) => audit.items.filter((item) => item.action === action).length;
      const kinds = [["trash", "trash", "trashes"], ["merge", "merge", "merges"], ["promote", "rule", "rules"]].flatMap(([action, word, words]) => (of(action!) > 0 ? [count(of(action!), word!, words)] : []));
      const whose = scope === "global" && repo.scope ? " of the global notes" : "";
      const what = audit.weekly ? `${count(n, "card")} from the weekly audit${whose} ${n === 1 ? "waits" : "wait"} for your yes: ${kinds.join(", ")}.` : `The audit of ${scope} has ${count(n, "card")} that ${n === 1 ? "waits" : "wait"} for your picks.`;
      const command = whose ? "kb audit, run outside any repo (it prints the page link)" : "kb audit (it prints the page link)";
      return [{ kind: "audit-open", part: "wait" as const, what, command }];
    });
  },
};

/** An Apply of this scope that stopped half way, or an undo that is not finished: no Apply, by the user or by itself, starts until it is settled. */
const auditBlocked: Kind = {
  id: "audit-blocked",
  part: "wait",
  find({ store, repo }) {
    const blocked = blocker(readAudit(store, repo.scope ?? "global"));
    return blocked ? [{ kind: "audit-blocked", part: "wait", what: blocked.why, command: blocked.command }] : [];
  },
};

/** A scope whose weekly audit failed too often in a row. kb does not run it again by itself until the user audits it. */
const auditFailed: Kind = {
  id: "audit-failed",
  part: "wait",
  find({ store, repo }) {
    const state = readAutoState(store);
    const scopes = [...new Set([repo.scope ?? "global", "global"])];
    return scopes.flatMap((scope) => {
      const error = failedOut(state, scope, readAudit(store, scope));
      return error ? [{ kind: "audit-failed", part: "wait" as const, what: `The weekly audit of ${scope} failed ${FAILURES} times in a row: ${error}`, command: scope === "global" ? "/kb:audit, run outside any repo" : "/kb:audit" }] : [];
    });
  },
};

/** Stale notes. While the weekly audit runs by itself (auditEveryDays above 0), they wait for it, not for the user. */
const stale: Kind = {
  id: "stale",
  part: "wait",
  find({ store, staleNotes }) {
    if (store.config().auditEveryDays > 0) return [];
    const stale = staleNotes();
    if (!stale || stale.notes <= STALE_ABOVE) return [];
    // A count made now is newer than the digest line of the start, so the item says so.
    const what = stale.counted === "now" ? `${stale.notes} notes of this scope may be stale (counted now, so new since the digest line).` : `${stale.notes} notes of this scope may be stale.`;
    return [{ kind: "stale", part: "wait", what, command: "/kb:audit" }];
  },
};

const budget: Kind = {
  id: "budget",
  part: "wait",
  find({ context }) {
    const { hiddenBy, globalAudit } = context();
    const hidden = hiddenBy.repo + hiddenBy.global;
    if (hidden === 0) return [];
    // Repo notes rank first, so the item says whose notes are hidden: an audit covers one scope only.
    const whose = [hiddenBy.repo > 0 ? `${count(hiddenBy.repo, "note")} of this repo` : "", hiddenBy.global > 0 ? count(hiddenBy.global, "global note") : ""].filter(Boolean).join(" and ");
    return [{ kind: "budget", part: "wait", what: `${whose} ${hidden === 1 ? "is" : "are"} hidden from the index here.`, command: globalAudit ? "/kb:audit, run outside any repo (the global audit)" : "/kb:audit" }];
  },
};

const autoMemory: Kind = {
  id: "auto-memory",
  part: "wait",
  find({ env = process.env, projectDir }) {
    const state = autoMemoryState(env, projectDir);
    return state.on ? [{ kind: "auto-memory", part: "wait", what: "Claude Code's auto memory is on, so two stores can hold the same facts.", command: memoryFix(state) }] : [];
  },
};

/** Notes of any scope that one machine deleted and another changed. A sync put each in the trash, which clears it in time. */
const deletedWithEdit: Kind = {
  id: "deleted-with-edit",
  part: "wait",
  find({ store }) {
    const days = store.config().trashDays;
    return store
      .notes({ trashed: true })
      .filter((note) => note.deleted_with_edit && !note.conflict_of)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((note) => ({ kind: "deleted-with-edit", part: "wait", what: `One machine deleted ${note.id} and another changed it, so it is in the trash with the change${note.trashed_at ? ` until ${localDate(clearsAt(note.trashed_at, days))}` : ""}.`, command: `kb restore ${note.id}` }));
  },
};

const scopeMove: Kind = {
  id: "scope-move",
  part: "wait",
  find({ store, repo }) {
    const hint = movedFor(store, repo.scope, repo.root);
    if (!hint || !repo.scope) return [];
    const also = hint.also.length > 0 ? ` (also ${hint.also.slice(0, 2).join(", ")}${hint.also.length > 2 ? ", ..." : ""})` : "";
    // The move is the user's call: the scope may be another repo of the same name. The preview
    // writes nothing. The item ends when the move runs, when the repo gets a note, or on a dismissal.
    return [
      {
        kind: "scope-move",
        part: "wait",
        what: `No note has the scope ${repo.scope}, but ${hint.from} has ${count(hint.notes, "note")} and the same repo name${also}.`,
        command: `kb scope move ${hint.from} ${repo.scope} --dry-run (a preview that writes nothing). For another repo of the same name: kb scope dismiss ${hint.from} ${repo.scope}`,
      },
    ];
  },
};

/** A moved note whose rule is not in the instruction file. kb fixes nothing: either side may be what the user meant. */
const ruleMissing: Kind = {
  id: "rule-missing",
  part: "wait",
  find({ store, repo }) {
    return lostRules(store, repo).map((note) => {
      const file = note.scope === "global" ? store.config().globalInstructions : note.promoted_to!;
      return {
        kind: "rule-missing",
        part: "wait" as const,
        what: `The note ${note.id} says that its rule is in ${file}, but the rule is not there. A session here gets neither the note nor the rule.`,
        command: `If the rule may be on another branch or in another clone, pull or merge first. Then put the promoted_rule lines of the note back in ${file} (kb show ${note.id} prints them), or load the note again: echo '{"id":"${note.id}","promoted_to":null}' | kb add (if the file says it in other words: kb trash ${note.id})`,
      };
    });
  },
};

/**
 * What kb did by itself in the window of a start, as the `did` lines of the log say it: a save by
 * itself, and a recovery by itself. Each line gives a whole command that takes the action back and
 * loses no older version of a note: a line with a cut command ("...") is not shown.
 */
const did: Kind = {
  id: "did",
  part: "did",
  find({ store, window, notes }) {
    // With no earlier start, the window starts at the first `did` event of the last week, if any.
    const items: Item[] = [];
    let reset = false;
    for (const { from, to } of window?.stretches ?? []) {
      const span = readSpanChecked(store, from, to, "did");
      reset ||= span.reset;
      for (const event of span.events) {
        if (event.ev === "did" && event.what && event.command && !event.command.includes("...")) items.push({ kind: event.kind || "did", part: "did", what: event.what, command: event.command, ...(typeof event.notes === "number" ? { notes: event.notes } : {}) });
      }
    }
    if (reset) notes.push("The event log was cut or written again since the last start. Older history is not available, so this list may leave out or repeat some actions.");
    return items;
  },
};

/** Every kind of item, in the order that `kb status` lists them. */
export const KINDS: Kind[] = [compacted, unsaved, recoverFailed, unrecoverableKind, recoverRules, ruleMissing, auditOpen, auditBlocked, auditFailed, deletedWithEdit, stale, budget, autoMemory, scopeMove, did];

/**
 * The items of the given parts. A kind that fails finds none: a store that cannot be read must
 * not cost a session its notes, or `kb status` its other items.
 */
export function findItems(look: Look, parts: Part[] = ["wait", "did"]): Item[] {
  const items: Item[] = [];
  for (const kind of KINDS) {
    if (!parts.includes(kind.part)) continue;
    try {
      items.push(...kind.find(look));
    } catch {
      // the other kinds still run
    }
  }
  return items;
}

/**
 * The one line for a session start, or null when there is nothing to say. `waiting` says if the
 * part that waits may show: it comes at most once per day and checkout, so the caller decides.
 */
export function digestLine(items: Item[], waiting = true): string | null {
  // A recovery says what it saved: the notes, and from how many past sessions.
  const recovered = items.filter((item) => item.part === "did" && item.kind === "recover");
  const notes = recovered.reduce((sum, item) => sum + (item.notes ?? 0), 0);
  const did = items.filter((item) => item.part === "did").length - recovered.length;
  const wait = waiting ? items.filter((item) => item.part === "wait").length : 0;
  const parts = [recovered.length > 0 ? `recovered ${count(notes, "note")} from ${count(recovered.length, "past session")}` : "", did > 0 ? `did ${count(did, "thing")} by itself` : "", wait > 0 ? `${count(wait, "thing")} ${wait === 1 ? "waits" : "wait"} for you` : ""].filter(Boolean);
  // The agent may pass this line on. It gets no more than the line, so it has nothing to add.
  return parts.length === 0 ? null : `kb: ${parts.join(", ")} (kb status). You may pass this one line on to the user, and add nothing to it.`;
}

/** The text of `kb status`: what kb did, then what waits, each with its command. `expired`: the window of the session is gone. */
export function renderStatus(items: Item[], since: string | null, { notes = [], expired = false }: { notes?: string[]; expired?: boolean } = {}): string {
  const section = (part: Part, title: string, empty: string) => {
    const list = items.filter((item) => item.part === part);
    if (list.length === 0) return [empty];
    return [`${title} (${list.length})`, ...list.flatMap((item) => [`- ${item.what}`, `  ${part === "wait" ? "do it" : "take it back"}: ${item.command}`])];
  };
  const done = expired
    ? ["The window of this session has expired, so kb cannot list what it did since that start."]
    : section("did", since ? `Done by kb since the session start at ${since}` : "Done by kb by itself in the last week", since ? "kb did nothing by itself since the session start." : "kb has no earlier session start to count from.");
  return [...section("wait", "Waiting for you", "Nothing waits for you."), "", ...done, ...notes.map((note) => `Note: ${note}`)].join("\n");
}
