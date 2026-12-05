// The audit deck, worked out from the agent's cards and the user's picks. No React here, so tests can run it.

import type { AuditCard, AuditData, AuditNote, AuditPick } from "../../../cli/wire.ts";

/**
 * What the user can pick on a card. keep says the note is still true. ask sends the note back to
 * the agent. edit opens the user's own text. promote moves the rule into an instruction file.
 */
export type Choice = "rewrite" | "ask" | "edit" | "trash" | "merge" | "keep" | "promote";

export interface Pick {
  action: Exclude<Choice, "edit">;
  /** The user's own text, from edit. */
  title?: string;
  body?: string;
  /** For ask: what is wrong with the note. */
  request?: string;
  /** For promote: the user's own text for the rule. */
  rule?: string;
  /** For keep: the user picked it on the card, so the note records the check. */
  checked?: boolean;
}

/** One step of the deck: a card, or a divider before a group of cards. */
export type Step = { type: "card"; card: AuditCard; i: number } | { type: "divider"; group: string; cards: number[] };

export const KEYS: Record<Choice, string> = { rewrite: "u", ask: "r", edit: "e", trash: "t", merge: "m", keep: "k", promote: "p" };

/** The key that takes the agent's pick, whatever it is. */
export const ACCEPT_KEY = "a";

/** The key that takes the agent's pick on every card the user has not picked yet. */
export const ACCEPT_REST_KEY = "A";

/** The steps in order: cards with no group first, then each group after its divider, in the order the agent gave. */
export function steps(cards: AuditCard[]): Step[] {
  const groups = new Map<string, number[]>();
  const loose: number[] = [];
  cards.forEach((card, i) => (card.group ? groups.set(card.group, [...(groups.get(card.group) ?? []), i]) : loose.push(i)));
  const card = (i: number): Step => ({ type: "card", card: cards[i]!, i });
  return [...loose.map(card), ...[...groups].flatMap(([group, ids]): Step[] => [{ type: "divider", group, cards: ids }, ...ids.map(card)])];
}

/**
 * The buttons of a card. The agent's pick comes first, as accept. Then the other picks, each once.
 */
export function choices(card: AuditCard): Choice[] {
  // Every card offers trash. On a card with several notes, trash takes every note on it.
  const all: Choice[] = card.promote ? ["promote", "keep", "trash"]
    : card.merge ? ["merge", "keep", "trash"]
    : [...(card.proposed ? (["rewrite"] as Choice[]) : []), "keep", "trash"];
  return [card.action, ...all.filter((c) => c !== card.action)];
}

/** The picks that change the text. They sit on the text box, not in the row of buttons. */
export const textChoices = (card: AuditCard): Choice[] => (card.merge && !card.promote ? ["edit"] : ["edit", "ask"]);

/** The choice a key takes on a card, if any. */
export function choiceForKey(card: AuditCard, key: string): Choice | undefined {
  if (key === ACCEPT_KEY) return card.action;
  return [...choices(card), ...textChoices(card)].find((c) => KEYS[c] === key);
}

export const agentPick = (card: AuditCard): Pick => ({ action: card.action });

/**
 * The notes that the picks take out of kb. A trash takes every note on the card. So does a move:
 * the rule then loads from the instruction file. A merge takes all but the note that stays.
 */
export function leaving(cards: AuditCard[], picks: Pick[]): AuditNote[] {
  return cards.flatMap((card, i) => {
    const action = picks[i]!.action;
    if (action === "trash" || action === "promote") return [card.note, ...(card.merge ?? [])];
    return action === "merge" ? (card.merge ?? []) : [];
  });
}

/** The notes on a card: its note, and the notes a merge or a move takes along. */
const notesOf = (card: AuditCard) => 1 + (card.merge?.length ?? 0);

/** How many notes the picks change, of how many notes the cards hold. A merge or a move changes every note on its card. */
export function changes(cards: AuditCard[], picks: Pick[]): { changed: number; total: number } {
  const changed = cards.reduce((n, card, i) => {
    const action = picks[i]!.action;
    return n + (action === "keep" ? 0 : action === "merge" || action === "promote" || action === "trash" ? notesOf(card) : 1);
  }, 0);
  return { changed, total: cards.reduce((n, card) => n + notesOf(card), 0) };
}

/**
 * Notes that still reach no session after the picks. The limit of the index is characters, so a
 * note that leaves makes room by the size of its line or of its brief, not by one place. A note
 * that had no line makes none: it loads at its trigger, or it is hidden itself. The hidden lines
 * take the room in rank order, and the first one that does not fit ends the index, as at a session
 * start. The count is an estimate: a new title changes the size of a line. `kb budget` counts
 * again after Apply.
 */
export function stillHidden(data: AuditData, picks: Pick[]): number {
  const out = leaving(data.cards, picks);
  const gone = new Set(out.map((note) => note.id));
  let room = data.index.room + out.reduce((sum, note) => sum + (note.place === "index" || note.place === "brief" ? note.chars : 0), 0);
  const waiting = data.hidden.filter((note) => !gone.has(note.id));
  const first = waiting.findIndex((note) => (room -= note.chars) < 0);
  return first < 0 ? 0 : waiting.length - first;
}

/** The file a promote card writes, by its name alone: CLAUDE.md. */
export const promoteFile = (card: AuditCard) => card.promote?.file.split("/").pop() ?? "CLAUDE.md";

/**
 * The lines Apply adds for a promote card: the rule, after a new heading when the section does not
 * exist yet. The user's own text takes the place of the agent's rule.
 */
export function promoteLines(card: AuditCard, pick: Pick): string[] {
  const promote = card.promote!;
  if (pick.rule === undefined) return promote.added;
  const heading = promote.added.slice(0, promote.added.length - promote.rule.split("\n").length);
  return [...heading, ...pick.rule.split("\n")];
}

/** The trash of a card, in words: it says when it takes more than one note. */
const trashLabel = (card: AuditCard) => {
  const n = notesOf(card);
  return n === 1 ? "trash" : n === 2 ? "trash both" : `trash all ${n}`;
};

/** The keep of a card, in words: a merge keeps both notes, a promote keeps the note in kb. */
const keepLabel = (card: AuditCard) => (card.promote ? "keep in kb" : card.merge ? "keep both" : "keep as is");

/** The words for a pick, as the card and the summary say it. */
export function pickLabel(card: AuditCard, pick: Pick): string {
  switch (pick.action) {
    case "promote":
      return `move to ${promoteFile(card)}${pick.rule !== undefined ? " with your text" : ""}`;
    case "rewrite":
      return pick.body !== undefined || pick.title !== undefined ? "rewrite with your text" : "rewrite with the agent's text";
    case "merge":
      return pick.body !== undefined || pick.title !== undefined ? "merge with your text" : "merge";
    case "ask":
      return "ask the agent to rewrite";
    case "keep":
      return keepLabel(card);
    case "trash":
      return trashLabel(card);
    default:
      return pick.action;
  }
}

/** The label of a choice's button. */
export function choiceLabel(card: AuditCard, choice: Choice): string {
  if (choice === "rewrite") return "use new text";
  if (choice === "promote") return `move to ${promoteFile(card)}`;
  if (choice === "ask") return "ask the agent";
  if (choice === "edit") return "edit";
  if (choice === "keep") return keepLabel(card);
  if (choice === "trash") return trashLabel(card);
  return choice;
}

/** The picks as the server takes them. keep is sent too, so the result says what the user kept. */
export function toPicks(cards: AuditCard[], picks: Pick[]): AuditPick[] {
  return cards.map((card, i) => {
    const pick = picks[i]!;
    const out: AuditPick = { id: card.id, action: pick.action };
    if (pick.title !== undefined) out.title = pick.title;
    if (pick.body !== undefined) out.body = pick.body;
    if (pick.request !== undefined) out.request = pick.request;
    if (pick.rule !== undefined) out.rule = pick.rule;
    if (pick.checked) out.checked = true;
    // The file the card showed, and its text: Apply refuses to put the rule in another file, or in this one after it changed.
    if (pick.action === "promote" && card.promote) {
      out.file = card.promote.path;
      out.fileHash = card.promote.hash;
    }
    return out;
  });
}

/**
 * The summary before Apply: each pick with the cards that have it, in a fixed order. titles names
 * the notes: for a trash or a move, every note on the card, since each one leaves kb.
 */
export function summary(cards: AuditCard[], picks: Pick[]): { label: string; action: Pick["action"]; ids: string[]; titles: string[] }[] {
  const groups = new Map<string, { label: string; action: Pick["action"]; ids: string[]; titles: string[] }>();
  const order = ["promote", "rewrite", "merge", "ask", "trash", "keep"];
  cards.forEach((card, i) => {
    const pick = picks[i]!;
    const label = pick.action === "ask" ? "sent back to the agent to rewrite" : pick.action === "trash" ? "trash" : pickLabel(card, pick);
    const group = groups.get(label) ?? { label, action: pick.action, ids: [], titles: [] };
    group.ids.push(card.id);
    group.titles.push(...(pick.action === "trash" || pick.action === "promote" ? [card.note, ...(card.merge ?? [])] : [card.note]).map((note) => note.title));
    groups.set(label, group);
  });
  return [...groups.values()].sort((a, b) => order.indexOf(a.action) - order.indexOf(b.action));
}
