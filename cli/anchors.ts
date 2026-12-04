// Anchors: the code a note depends on, and a hash of that code as a check of the note saw it.
// An anchor is a repo-relative path, or `path#symbol`. A hash lets kb tell at any later moment, on
// any machine and with no git, that the code is not what the check saw.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { maskSecrets } from "./secrets.ts";
import { git } from "./store.ts";

/** An anchor's path, and its symbol after "#" or "". */
export function splitAnchor(anchor: string): { path: string; symbol: string } {
  const hash = anchor.indexOf("#");
  return hash === -1 ? { path: anchor, symbol: "" } : { path: anchor.slice(0, hash), symbol: anchor.slice(hash + 1) };
}

/** The file of an anchor path in the checkout at root. null when the path leaves the checkout or is not there. */
export function anchorFile(root: string, path: string): string | null {
  const full = resolve(root, path);
  return (full !== root && !full.startsWith(root + sep)) || !existsSync(full) ? null : full;
}

/** A file over this size is not read: reading it would slow a session start. */
const READ_MAX_BYTES = 2_000_000;

/** Reads the text of anchored files, each file once. null: not a regular file, too large, or unreadable. */
export type AnchorReader = (full: string) => string | null;

export function anchorReader(): AnchorReader {
  const texts = new Map<string, string | null>();
  return (full) => {
    if (!texts.has(full)) {
      let text: string | null = null;
      try {
        // A pipe or a device blocks a read, so only a regular file is read.
        const stat = statSync(full);
        if (stat.isFile() && stat.size <= READ_MAX_BYTES) text = readFileSync(full, "utf8");
      } catch {
        // unreadable: no check applies
      }
      texts.set(full, text);
    }
    return texts.get(full)!;
  };
}

const indentOf = (line: string) => line.length - line.trimStart().length;
const CLOSER = /^[)\]}]/;
/** A line that goes on below: it ends with an open bracket, a colon, a comma or an arrow. */
const GOES_ON = /(?:[([{:,]|=>)$/;

/**
 * The lines of a text that belong to a symbol: each line that names it, with the block under that
 * line. kb parses no language, so a block is what the indent shows: the lines below that are
 * indented more, and at the same indent a line that opens the body ("{") or closes it ("}", ")").
 * A line that closes and opens again ("} else {", ") {") keeps the block open. So the line of a
 * definition gives its whole body, and the line of a call gives the call. null when no line names
 * the symbol.
 */
export function symbolLines(text: string, symbol: string): string[] | null {
  const lines = text.split("\n");
  // A name is matched as a whole word, so `append` does not take the block of `appendRow`. A
  // symbol that is no word in the file ("a.b", a part of a string) is matched as text.
  const word = new RegExp(`(?<![\\w$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`);
  let named = lines.flatMap((line, at) => (word.test(line) ? [at] : []));
  if (named.length === 0) named = lines.flatMap((line, at) => (line.includes(symbol) ? [at] : []));
  if (named.length === 0) return null;
  const taken = new Set<number>();
  for (const at of named) {
    taken.add(at);
    const base = indentOf(lines[at]!);
    for (let next = at + 1; next < lines.length; next++) {
      const line = lines[next]!;
      const code = line.trim();
      if (!code) continue;
      const indent = indentOf(line);
      if (indent > base) taken.add(next);
      else if (indent === base && code.startsWith("{")) taken.add(next);
      else if (indent === base && CLOSER.test(code)) {
        taken.add(next);
        if (!GOES_ON.test(code)) break;
      } else break;
    }
  }
  return [...taken].sort((a, b) => a - b).map((at) => lines[at]!);
}

/**
 * The hash of the text of an anchor: the whole file, or the lines of the symbol. Each line is
 * trimmed and an empty line is left out, so a new indent or a blank line changes nothing. null
 * when the symbol is not in the text.
 */
export function hashText(text: string, symbol = ""): string | null {
  const lines = symbol ? symbolLines(text, symbol) : text.split("\n");
  if (!lines) return null;
  const content = lines.map((line) => line.trim()).filter(Boolean).join("\n");
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

export type AnchorHashes = Record<string, string>;

/** The hash of each anchor that `text` gives a text for. An anchor with no text has no hash: a folder, a file that is gone or too large. */
function hashEach(anchors: string[], text: (path: string) => string | null): AnchorHashes {
  const hashes: AnchorHashes = {};
  for (const anchor of anchors) {
    const { path, symbol } = splitAnchor(anchor);
    const content = text(path);
    const hash = content === null ? null : hashText(content, symbol);
    if (hash !== null) hashes[anchor] = hash;
  }
  return hashes;
}

/** The hashes of the anchors as the files in the checkout are now. This is what a check of the note saw, also with changes that are not committed. */
export function hashAnchors(anchors: string[], root: string, read: AnchorReader = anchorReader()): AnchorHashes {
  return hashEach(anchors, (path) => {
    const full = anchorFile(root, path);
    return full === null ? null : read(full);
  });
}

/**
 * The hashes of the anchors as the files were at a commit, for a check that is recorded at that
 * commit and not now. A later load reads the file in the checkout, so the text here must be the
 * text that a checkout gives: `--filters` runs the filters of a checkout, and a file over the read
 * limit gets no hash here either. Else such an anchor has a hash that no load can compare.
 */
export function hashAnchorsAt(anchors: string[], root: string, commit: string): AnchorHashes {
  const texts = new Map<string, string | null>();
  return hashEach(anchors, (path) => {
    if (!texts.has(path)) {
      // A path that leaves the repo, or names a folder, gives no blob.
      const clean = path.replace(/^(\.\/)+/, "");
      const blob = clean !== "" && !clean.split("/").includes("..") && git(root, "cat-file", "-t", `${commit}:${clean}`).out === "blob";
      const shown = blob ? git(root, "cat-file", "--filters", `${commit}:${clean}`) : null;
      texts.set(path, shown?.ok && Buffer.byteLength(shown.out) <= READ_MAX_BYTES ? shown.out : null);
    }
    return texts.get(path)!;
  });
}

/** The anchors of a note that have a hash, and whose text is not what the last check saw. An anchor that is gone is not one: it has its own reason. */
export function hashChanged(note: { anchors: string[]; anchor_hashes?: AnchorHashes }, root: string, read: AnchorReader = anchorReader()): string[] {
  const hashes = note.anchor_hashes;
  if (!hashes) return [];
  const now = hashAnchors(note.anchors.filter((anchor) => hashes[anchor] !== undefined), root, read);
  return Object.keys(now).filter((anchor) => now[anchor] !== hashes[anchor]);
}

// ---- symbol anchors at a write: a note that names a symbol of its file anchors on that symbol ----

/** An anchor path in one form: "./src//a.ts" and "src/a.ts" are the same file. */
export function samePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/(?:\.\/)+/g, "/").replace(/\/$/, "");
}

/** A language that kb can read the top-level names of: the lines that declare one, and the quote of a string that can span lines. */
interface Language {
  declares: RegExp;
  quotes: string[];
}

const NAME = String.raw`([A-Za-z_$][\w$]*)`;
/**
 * The top-level declarations of the languages kb sees most. kb parses no language, so a
 * declaration is a keyword at column 0. An indented line is a method or a local, and its name may
 * be in the file more than once, so it never counts.
 */
const LANGUAGES: [RegExp, Language][] = [
  [/\.(?:[cm]?[jt]sx?)$/, { declares: new RegExp(String.raw`^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|interface|enum|const\s+enum|const|let|var|type|namespace)\s+${NAME}`), quotes: ["`"] }],
  [/\.py$/, { declares: new RegExp(String.raw`^(?:async\s+)?(?:def|class)\s+${NAME}`), quotes: ['"""', "'''"] }],
  [/\.rs$/, { declares: new RegExp(String.raw`^(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|async|unsafe|extern(?:\s+"[^"]*")?)\s+)*(?:fn|struct|enum|trait|type|const|static|mod|union)\s+${NAME}`), quotes: [] }],
  [/\.go$/, { declares: new RegExp(String.raw`^(?:func\s+(?:\([^)]*\)\s*)?|type\s+|const\s+|var\s+)${NAME}`), quotes: ["`"] }],
];

/**
 * The names that a file declares once at its top level. A name declared twice (two receivers of a
 * Go method, an overload) is left out: an anchor on it would not say which one. A line inside a
 * string that spans lines, such as a template, declares nothing. null for a language kb does not read.
 */
export function declaredNames(path: string, text: string): Set<string> | null {
  const language = LANGUAGES.find(([ext]) => ext.test(path))?.[1];
  if (!language) return null;
  const count = new Map<string, number>();
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const name = open === null ? language.declares.exec(line)?.[1] : undefined;
    if (name) count.set(name, (count.get(name) ?? 0) + 1);
    for (const quote of language.quotes) {
      if (open !== null && open !== quote) continue;
      // A quote after a backslash is part of the string.
      const seen = line.split(quote).length - 1 - (line.split(`\\${quote}`).length - 1);
      if (seen % 2 === 1) open = open === null ? quote : null;
    }
  }
  return new Set([...count].filter(([, n]) => n === 1).map(([name]) => name));
}

/** A code span that is one name, or a call of one: `total`, `total()`, `total(rows)`. A path, a member or a sentence is no such span. */
const NAME_SPAN = /^([A-Za-z_$][\w$]*)(?:\([^()]*\))?$/;

/** The names that a note's text gives as code: each code span that is one name. */
export function namesInText(text: string): Set<string> {
  const names = new Set<string>();
  for (const [, span] of text.matchAll(/`([^`\n]+)`/g)) {
    const name = NAME_SPAN.exec(span!.trim())?.[1];
    if (name) names.add(name);
  }
  return names;
}

/** A note that names more symbols of one file than this is about the file, so its anchor stays on the file. */
export const SYMBOLS_PER_FILE = 3;

/** One anchor on a whole file that a write turned into anchors on symbols. */
export interface Narrowed {
  from: string;
  to: string[];
}

/** The text of an anchor path, or null: a folder, a file that is not there, or a file kb does not read. */
export type PathText = (path: string) => string | null;

/** The text of each anchor path in the checkout at root. */
export const checkoutText = (root: string, read: AnchorReader = anchorReader()): PathText => (path) => {
  const full = anchorFile(root, path);
  return full === null ? null : read(full);
};

/** The text of each anchor path as it was at a commit. */
export const commitText = (root: string, commit: string): PathText => (path) => textAt(root, commit, path);

/**
 * The anchors of a note, with each anchor on a whole file that the note's text names a symbol of
 * turned into `path#symbol`, one per symbol. An anchor on a symbol gives no mark for a change
 * elsewhere in the file: a comment, another function. kb narrows only when it is sure: the note
 * names the symbol in a code span, and the file declares it once at its top level in a language
 * kb reads. A path in `keep` stays whole: the writer gave it on purpose. So does a path that the
 * note already anchors on a symbol, and a file of which the note names more than SYMBOLS_PER_FILE.
 */
export function narrowAnchors(anchors: string[], text: string, textOf: PathText, keep: ReadonlySet<string> = new Set()): { anchors: string[]; narrowed: Narrowed[] } {
  const named = namesInText(text);
  const narrowed: Narrowed[] = [];
  if (named.size === 0) return { anchors, narrowed };
  const onSymbol = new Set(anchors.map(splitAnchor).filter((each) => each.symbol).map((each) => samePath(each.path)));
  const out: string[] = [];
  for (const anchor of anchors) {
    const { path, symbol } = splitAnchor(anchor);
    const whole = !symbol && !keep.has(samePath(path)) && !onSymbol.has(samePath(path));
    const content = whole ? textOf(path) : null;
    const declared = content === null ? null : declaredNames(path, content);
    const defined = declared === null ? [] : [...declared].filter((name) => named.has(name) && hashText(content!, name) !== null);
    const to = defined.map((name) => `${path}#${name}`).filter((each) => !out.includes(each));
    if (to.length === 0 || defined.length > SYMBOLS_PER_FILE) {
      out.push(anchor);
      continue;
    }
    out.push(...to);
    narrowed.push({ from: anchor, to });
  }
  return { anchors: out, narrowed };
}

// ---- the lines that changed, so the session that gets the mark can judge the note in place ----

/** The text of an anchor, as lines the hash sees: trimmed, with no empty line. null when there is none. */
function hashedLines(text: string, symbol: string): string[] | null {
  const lines = symbol ? symbolLines(text, symbol) : text.split("\n");
  return lines ? lines.map((line) => line.trim()).filter(Boolean) : null;
}

/** Past this many cells (lines before times lines after, between the same start and end), the diff is not worked out. */
const DIFF_CELLS = 250_000;
/** A file over this size gets no changed lines: masking its secrets would slow a hook. */
const PREVIEW_MAX_CHARS = 256_000;
/** A text with a NUL, a control character or a byte that is no UTF-8 is not shown. */
const BINARY = /[\u0000-\u0008\u000E-\u001F�]/;

/**
 * The lines that left and the lines that came, as "- line" and "+ line", in the order of the text.
 * The same start and end are cut first. The middle is matched by the longest common subsequence.
 * null when the middle is too large to match: then no diff is right, and none is given.
 */
export function lineDiff(before: string[], after: string[]): string[] | null {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const a = before.slice(start, before.length - end);
  const b = after.slice(start, after.length - end);
  if (a.length * b.length > DIFF_CELLS || a.length + b.length > DIFF_CELLS) return null;
  // common[i][j]: the length of the longest common subsequence of a[i..] and b[j..].
  const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (j >= b.length || (i < a.length && common[i + 1]![j]! >= common[i]![j + 1]!)) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  return out;
}

/** The text of a file at a commit, as a checkout gives it. null when the commit or the file is not there. */
function textAt(root: string, commit: string, path: string): string | null {
  const clean = samePath(path);
  if (clean === "" || clean.split("/").includes("..")) return null;
  const shown = git(root, "cat-file", "--filters", `${commit}:${clean}`);
  return shown.ok && Buffer.byteLength(shown.out) <= READ_MAX_BYTES ? shown.out : null;
}

/** The changed lines of a note, and the anchors that changed but whose lines kb cannot tell. */
export interface ChangedLines {
  text: string;
  unknown: string[];
}

/**
 * The note's anchors that `changed` names. A hashed anchor is named as it is. An anchor with no
 * hash is compared by commit and named by its path, so `file#limit` keeps its symbol here.
 */
function changedAnchors(note: { anchors: string[]; anchor_hashes?: AnchorHashes }, changed: string[]): string[] {
  const named = new Set(changed);
  return note.anchors.filter((anchor) => named.has(anchor) || (note.anchor_hashes?.[anchor] === undefined && named.has(splitAnchor(anchor).path)));
}

/**
 * The changes of the anchors of a note since its last check, as text a session reads: a line with
 * the anchor, then its lines that left ("- ") and came ("+ "), with each secret masked. The text
 * of the check is the file at `verified_at_commit`, and only when it is the text the check saw:
 * for an anchor with a hash, the hash of that text must match. Else the anchor is in `unknown`:
 * a check of text that no commit holds, no commit, a binary or too large file. The text is cut at
 * `max` characters with "\n..." in them. Each anchor costs a git call, so the work stops when the
 * text is full or after `anchorsMax` anchors.
 */
export function changedLines(note: { anchors: string[]; anchor_hashes?: AnchorHashes; verified_at_commit?: string }, changed: string[], root: string, max: number, read: AnchorReader = anchorReader(), anchorsMax = Infinity): ChangedLines {
  const result: ChangedLines = { text: "", unknown: [] };
  if (max < 8) return result;
  const commit = note.verified_at_commit;
  const lines: string[] = [];
  let size = 0;
  let tried = 0;
  for (const anchor of changedAnchors(note, changed)) {
    if (size > max || tried >= anchorsMax) break;
    const { path, symbol } = splitAnchor(anchor);
    const full = anchorFile(root, path);
    const now = full === null ? null : read(full);
    // A file that is gone, or a folder, has its own reason and no lines.
    if (now === null) continue;
    tried++;
    const then = commit ? textAt(root, commit, path) : null;
    const hash = note.anchor_hashes?.[anchor];
    const known = then !== null && then.length <= PREVIEW_MAX_CHARS && now.length <= PREVIEW_MAX_CHARS && !BINARY.test(then) && !BINARY.test(now) && (hash === undefined || hashText(then, symbol) === hash);
    // The secrets go before the diff, so a key over several lines is still seen whole.
    const before = known ? hashedLines(maskSecrets(then), symbol) : null;
    const after = known ? hashedLines(maskSecrets(now), symbol) ?? [] : null;
    const diff = before && after ? lineDiff(before, after) : null;
    if (diff === null) {
      result.unknown.push(anchor);
      continue;
    }
    if (diff.length === 0) continue;
    for (const line of [`${anchor}:`, ...diff]) {
      lines.push(line);
      size += line.length + 1;
      if (size > max) break;
    }
  }
  const text = lines.join("\n");
  if (text.length <= max) result.text = text;
  else {
    const cut = text.slice(0, max - 4);
    const line = cut.lastIndexOf("\n");
    result.text = `${line > (max - 4) / 2 ? cut.slice(0, line) : cut}\n...`;
  }
  return result;
}
