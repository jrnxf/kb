// What kb did by itself, and what waits for the user. The one place that knows every such item.
// `kb status` lists them all. The session start turns them into one digest line.
//
// To add an item, add a `Kind` to KINDS. A kind finds its items and says for each the one command
// that does the work, or takes it back. Nothing else changes: the list and the line both read KINDS.
//
// An item is a fact for the user. No item is a sentence that the agent is asked to say.

import { type ContextResult, movedFor } from "../cli/context.ts";
import { readLog } from "../cli/log.ts";
import type { RepoInfo } from "../cli/scope.ts";
import { compactedSessions, endedHere } from "../cli/session.ts";
import type { Store } from "../cli/store.ts";
import { MEMORY_ON_FIX, autoMemoryOn } from "./auto-memory.ts";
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
  projectDir?: string;
  /** The context of this scope as a new policy gives it. Lazy: only a kind that needs it pays for it. */
  context: () => ContextResult;
  /** Notes that may be stale in this scope, or null when not known. */
  staleNotes: () => number | null;
  /** Measure the sessions of other directories too. A session start leaves them out when its line cannot come. */
  elsewhere?: boolean;
  /** The time, in ms, that the measure of unsaved sessions may take. */
  budget?: number;
  /** The time of the session start that `did` items count from, as the log writes times. Null: no such start. */
  since: string | null;
}

export interface Kind {
  id: string;
  part: Part;
  find(look: Look): Item[];
}

/** More stale notes than this make an item. Fewer are not worth the user's time. */
export const STALE_ABOVE = 5;

const count = (n: number, noun: string, nouns = `${noun}s`) => `${n} ${n === 1 ? noun : nouns}`;

const compacted: Kind = {
  id: "compacted",
  part: "wait",
  find({ store, cwd, repo }) {
    const here = endedHere(cwd, repo.root);
    const n = compactedSessions(store).filter(here).length;
    return n === 0 ? [] : [{ kind: "compacted", part: "wait", what: `${count(n, "session")} here ${n === 1 ? "was" : "were"} compacted with no /kb:save after. What came before lives only in the summary.`, command: "/kb:save, in that session" }];
  },
};

const unsaved: Kind = {
  id: "unsaved",
  part: "wait",
  find({ store, cwd, repo, session, elsewhere, budget }) {
    const lost = lostSessions(store, cwd, repo.root, { session, elsewhere, budget });
    const items: Item[] = [];
    if (lost.here > 0) items.push({ kind: "unsaved", part: "wait", what: `${count(lost.here, "earlier session")} here ended with no /kb:save.`, command: "/kb:recover (/kb:recover forget drops the record)" });
    if (lost.elsewhere >= ELSEWHERE_FLOOR) items.push({ kind: "unsaved", part: "wait", what: `${lost.elsewhere} sessions in other directories ended with no /kb:save.`, command: "/kb:recover all" });
    return items;
  },
};

const stale: Kind = {
  id: "stale",
  part: "wait",
  find({ staleNotes }) {
    const n = staleNotes();
    return n !== null && n > STALE_ABOVE ? [{ kind: "stale", part: "wait", what: `${n} notes of this scope may be stale.`, command: "/kb:audit" }] : [];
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
  find({ cwd, env = process.env, projectDir }) {
    return autoMemoryOn(env, projectDir || cwd) ? [{ kind: "auto-memory", part: "wait", what: "Claude Code's auto memory is on, so two stores can hold the same facts.", command: MEMORY_ON_FIX }] : [];
  },
};

const scopeMove: Kind = {
  id: "scope-move",
  part: "wait",
  find({ store, repo }) {
    const hint = movedFor(store, repo.scope, repo.root);
    if (!hint || !repo.scope) return [];
    const also = hint.also.length > 0 ? ` (also ${hint.also.slice(0, 2).join(", ")}${hint.also.length > 2 ? ", ..." : ""})` : "";
    return [{ kind: "scope-move", part: "wait", what: `No note has the scope ${repo.scope}, but ${hint.from} has ${count(hint.notes, "note")} and the same repo name${also}.`, command: `kb scope move ${hint.from} ${repo.scope} --dry-run` }];
  },
};

const recovered: Kind = {
  id: "recovered",
  part: "did",
  find({ store, since }) {
    if (!since) return [];
    const done = readLog(store, { since: new Date(since), ev: "recover" }).flatMap((event) => (event.ev === "recover" ? [event.notes] : []));
    const ids = [...new Set(done.flat())];
    if (ids.length === 0) return [];
    return [{ kind: "recovered", part: "did", what: `Recovered ${count(ids.length, "note")} from ${count(done.length, "earlier session")}.`, command: `kb trash ${ids.slice(0, 3).join(" ")}${ids.length > 3 ? " ..." : ""}` }];
  },
};

/** Every kind of item, in the order that `kb status` lists them. */
export const KINDS: Kind[] = [compacted, unsaved, stale, budget, autoMemory, scopeMove, recovered];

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
 * The time of the last session start that was new, a /clear or a first start, or null. A start of
 * a subagent or a headless run does not count. Older than 40 days is not looked for.
 */
export function lastStart(store: Store, now = new Date()): string | null {
  try {
    const starts = readLog(store, { since: new Date(now.getTime() - 40 * 86_400_000), ev: "start" }).filter(
      (event) => event.ev === "start" && (event.source === "startup" || event.source === "clear") && !event.agent && !event.headless,
    );
    return starts.at(-1)?.t ?? null;
  } catch {
    return null;
  }
}

/**
 * The time that `kb status` counts from. In a session, the one that its last new start counted
 * from, as the start wrote it, so the list and the digest line of that start agree. Else, and for
 * a start of an older kb, the last new start.
 */
export function statusSince(store: Store, session?: string): string | null {
  if (session !== undefined) {
    try {
      const own = readLog(store, { session, ev: "start" }).findLast((event) => event.ev === "start" && event.since !== undefined);
      if (own?.ev === "start" && own.since !== undefined) return own.since;
    } catch {
      // the last new start still counts
    }
  }
  return lastStart(store);
}

/**
 * The one line for a session start, or null when there is nothing to say. `waiting` says if the
 * part that waits may show: it comes at most once per day and checkout, so the caller decides.
 */
export function digestLine(items: Item[], waiting = true): string | null {
  const did = items.filter((item) => item.part === "did").length;
  const wait = waiting ? items.filter((item) => item.part === "wait").length : 0;
  const parts = [did > 0 ? `did ${count(did, "thing")} by itself` : "", wait > 0 ? `${count(wait, "thing")} ${wait === 1 ? "waits" : "wait"} for you` : ""].filter(Boolean);
  // The agent may pass this line on. It gets no more than the line, so it has nothing to add.
  return parts.length === 0 ? null : `kb: ${parts.join(", ")} (kb status). You may pass this one line on to the user, and nothing more.`;
}

/** The text of `kb status`: what kb did, then what waits, each with its command. */
export function renderStatus(items: Item[], since: string | null): string {
  const section = (part: Part, title: string, empty: string) => {
    const list = items.filter((item) => item.part === part);
    if (list.length === 0) return [empty];
    return [`${title} (${list.length})`, ...list.flatMap((item) => [`- ${item.what}`, `  ${part === "wait" ? "do it" : "take it back"}: ${item.command}`])];
  };
  return [...section("wait", "Waiting for you", "Nothing waits for you."), "", ...section("did", `Done by kb since the session start at ${since ?? "an unknown time"}`, since ? "kb did nothing by itself since the session start." : "kb has no earlier session start to count from.")].join("\n");
}
