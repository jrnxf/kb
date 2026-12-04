// Anchors: the code a note depends on, and a hash of that code as a check of the note saw it.
// An anchor is a repo-relative path, or `path#symbol`. A hash lets kb tell at any later moment, on
// any machine and with no git, that the code is not what the check saw.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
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

/**
 * A line that defines a name, in the languages kb sees most: a function, a class, a const, a type.
 * kb parses no language, so this is a word before the name at the start of a line. A function or a
 * class may be indented, as a method is. A const, a let, a var or a type counts only at column 0,
 * so a local inside a body is no symbol of the file.
 */
const DEFINITION = /^\s*(?:(?:export|default|declare|async|pub(?:\([^)]*\))?|public|private|protected|static|abstract|readonly|final)\s+)*(?:function\*?|class|interface|enum|def|fn|func|struct|trait|module|namespace)\s+([A-Za-z_$][\w$]*)/;
const TOP_DEFINITION = /^(?:(?:export|declare|pub(?:\([^)]*\))?)\s+)*(?:const|let|var|type)\s+([A-Za-z_$][\w$]*)/;

/** The names that a text defines. */
export function definedNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const name = (DEFINITION.exec(line) ?? TOP_DEFINITION.exec(line))?.[1];
    if (name) names.add(name);
  }
  return names;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
/** A word that only code writes: an inner capital, an underscore or a "$". A plain word such as "total" counts only in a code span. */
const CODE_WORD = /^(?:[a-z$][\w$]*[A-Z_$][\w$]*|[A-Z][a-z\d]+[A-Z][\w$]*|_[\w$]+|[\w$]+_[\w$]*)$/;

/** The names that a note's text gives as code: each name in a `code span`, and each word that only code writes. */
export function namesInText(text: string): Set<string> {
  const names = new Set<string>();
  // A part of a path in a span (`src/rates.ts`) is no name. The part after "#" of an anchor is.
  for (const [, span] of text.matchAll(/`([^`\n]+)`/g)) {
    for (const found of span!.matchAll(IDENTIFIER)) {
      const [name] = found;
      const at = found.index;
      if (span![at - 1] !== "/" && span![at + name.length] !== "/") names.add(name);
    }
  }
  for (const [word] of text.replace(/`[^`\n]*`/g, " ").matchAll(IDENTIFIER)) if (CODE_WORD.test(word)) names.add(word);
  return names;
}

/** A note that names more symbols of one file than this is about the file, so its anchor stays on the file. */
export const SYMBOLS_PER_FILE = 3;

/** One anchor on a whole file that a write turned into anchors on symbols. */
export interface Narrowed {
  from: string;
  to: string[];
}

/**
 * The anchors of a note, with each anchor on a whole file that the note's text names a symbol of
 * turned into `path#symbol`, one per symbol. An anchor on a symbol gives no mark for a change
 * elsewhere in the file: a comment, another function. A path in `keep` stays whole: the writer
 * gave it on purpose. A folder, a file that kb cannot read, and a file of which the text names no
 * symbol, more than SYMBOLS_PER_FILE, or only symbols the note already anchors, stay as they are.
 */
export function narrowAnchors(anchors: string[], text: string, root: string, keep: ReadonlySet<string> = new Set(), read: AnchorReader = anchorReader()): { anchors: string[]; narrowed: Narrowed[] } {
  const named = namesInText(text);
  const narrowed: Narrowed[] = [];
  if (named.size === 0) return { anchors, narrowed };
  const out: string[] = [];
  for (const anchor of anchors) {
    const { path, symbol } = splitAnchor(anchor);
    const full = symbol || keep.has(path) ? null : anchorFile(root, path);
    const content = full === null ? null : read(full);
    const defined = content === null ? [] : [...definedNames(content)].filter((name) => named.has(name) && hashText(content, name) !== null);
    const to = defined.map((name) => `${path}#${name}`).filter((each) => !anchors.includes(each) && !out.includes(each));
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
function hashedLines(text: string | null, symbol: string): string[] | null {
  if (text === null) return null;
  const lines = symbol ? symbolLines(text, symbol) : text.split("\n");
  return lines ? lines.map((line) => line.trim()).filter(Boolean) : null;
}

/** Past this many lines between the same start and end, the diff gives every line of both sides, with no match. */
const DIFF_CELLS = 250_000;

/**
 * The lines that left and the lines that came, as "- line" and "+ line", in the order of the text.
 * The same start and end are cut first. The middle is matched by the longest common subsequence.
 */
export function lineDiff(before: string[], after: string[]): string[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const a = before.slice(start, before.length - end);
  const b = after.slice(start, after.length - end);
  if (a.length * b.length > DIFF_CELLS) return [...a.map((line) => `- ${line}`), ...b.map((line) => `+ ${line}`)];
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
  const clean = path.replace(/^(\.\/)+/, "");
  if (clean === "" || clean.split("/").includes("..")) return null;
  const shown = git(root, "cat-file", "--filters", `${commit}:${clean}`);
  return shown.ok && Buffer.byteLength(shown.out) <= READ_MAX_BYTES ? shown.out : null;
}

/**
 * The changes of the anchors of a note since its last check, as text a session reads: a line with
 * the anchor, then its lines that left ("- ") and came ("+ "). The text at the last check is the
 * file at `verified_at_commit`, so it runs one git call per anchor, and a hook calls it only for a
 * note that it gives with the mark. The text is cut at `max` characters. "" when nothing can be
 * shown: no commit, a commit that the clone does not have, a folder, or no change in the lines.
 */
export function changedLines(note: { verified_at_commit?: string }, anchors: string[], root: string, max: number, read: AnchorReader = anchorReader()): string {
  const commit = note.verified_at_commit;
  if (!commit || max <= 0) return "";
  const parts: string[] = [];
  for (const anchor of anchors) {
    const { path, symbol } = splitAnchor(anchor);
    const full = anchorFile(root, path);
    const after = hashedLines(full === null ? null : read(full), symbol);
    const before = hashedLines(textAt(root, commit, path), symbol);
    if (after === null || before === null) continue;
    const diff = lineDiff(before, after);
    if (diff.length > 0) parts.push(`${anchor}:`, ...diff);
  }
  const text = parts.join("\n");
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const line = cut.lastIndexOf("\n");
  return `${line > max / 2 ? cut.slice(0, line) : cut}\n...`;
}
