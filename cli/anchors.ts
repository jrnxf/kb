// Anchors: the code a note depends on, and a hash of that code as a check of the note saw it.
// An anchor is a repo-relative path, or `path#symbol`. A hash lets kb tell at any later moment, on
// any machine and with no git, that the code is not what the check saw.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { maskToolText } from "./secrets.ts";
import { git, gitWithin } from "./store.ts";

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
      texts.set(path, textAt(root, commit, path, true));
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

/** An anchor path in one form: "./src//a.ts" and "src/a.ts" are the same file. */
export function samePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/(?:\.\/)+/g, "/").replace(/\/$/, "");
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
/** A text with a control character other than a tab, a line feed or a carriage return, or a byte that is no UTF-8, is not shown. */
const BINARY = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/;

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

/** Git's mode of a symbolic link. Its blob is the target path, never the text that a checkout reads through it. */
const SYMLINK_MODE = "120000";

/** The time ran out for a read of git. The caller shows what it has, and no lines for the rest. */
class Late extends Error {}

/**
 * The text of a file at a commit. null when the commit or the file is not there, or the path
 * leaves the repo, names a folder, is a symbolic link or is over the read limit.
 *
 * With `filters` the text is the text a checkout gives, through the filters of the repo: a hash
 * of it compares with a later load. Without them it is the blob as git stores it, and no filter
 * runs: a filter can be slow (git-lfs fetches its file), and a hook cannot wait for it. An LFS
 * file is then a short pointer whose hash is not the hash of the check, so it gives no lines.
 * `deadline` (a `performance.now()` time) kills a git that runs past it, and throws Late.
 */
function textAt(root: string, commit: string, path: string, filters: boolean, deadline = Infinity): string | null {
  const clean = samePath(path);
  if (clean === "" || clean.split("/").includes("..")) return null;
  const run = (...args: string[]) => gitBy(root, deadline, ...args);
  // "<mode> <type> <object> <size>\t<path>": one entry, the path itself.
  const entry = run("ls-tree", "-l", "-z", commit, "--", clean);
  const [info, named] = entry.ok ? entry.out.replace(/\0$/, "").split("\t") : [];
  const [mode, type, object, size] = info ? info.split(/ +/) : [];
  if (named !== clean || type !== "blob" || mode === SYMLINK_MODE || !object || Number(size) > READ_MAX_BYTES) return null;
  const shown = filters ? run("cat-file", "--filters", `${commit}:${clean}`) : run("cat-file", "blob", object);
  return shown.ok && Buffer.byteLength(shown.out) <= READ_MAX_BYTES ? shown.out : null;
}

/** git that is killed at `deadline` (a `performance.now()` time), and throws Late then. */
function gitBy(root: string, deadline: number, ...args: string[]): { ok: boolean; out: string } {
  if (deadline === Infinity) return git(root, ...args);
  const result = gitWithin(root, deadline - performance.now(), ...args);
  if (result.late) throw new Late();
  return result;
}

/** True when the checkout gives a file a filter, so its blob is not the text a checkout gives. */
function hasFilter(root: string, path: string, deadline: number): boolean {
  // "<path>\0filter\0<value>\0". check-attr reads the attributes and runs no filter.
  const attr = gitBy(root, deadline, "check-attr", "-z", "filter", "--", samePath(path));
  const value = attr.ok ? attr.out.split("\0")[2] : undefined;
  return value !== "unspecified" && value !== "unset";
}

/** True when a file is in the checkout at root once every link on its way is followed. */
function inCheckout(root: string, full: string): boolean {
  try {
    const home = realpathSync(root);
    const real = realpathSync(full);
    return real === home || real.startsWith(home + sep);
  } catch {
    return false;
  }
}

/** The changed lines of a note, and the anchors that changed but whose lines kb cannot tell. */
export interface ChangedLines {
  text: string;
  unknown: string[];
  /** The deadline passed before every anchor was read. */
  late: boolean;
}

/**
 * The note's anchors that `changed` names. A hashed anchor is named as it is. An anchor with no
 * hash is compared by commit and named by its path, so `file#limit` keeps its symbol here.
 */
function changedAnchors(note: { anchors: string[]; anchor_hashes?: AnchorHashes }, changed: string[]): string[] {
  const named = new Set(changed.map(sameAnchor));
  return note.anchors.filter((anchor) => named.has(sameAnchor(anchor)) || (note.anchor_hashes?.[anchor] === undefined && named.has(samePath(splitAnchor(anchor).path))));
}

/** An anchor in one form: its path as `samePath` gives it, and its symbol. */
function sameAnchor(anchor: string): string {
  const { path, symbol } = splitAnchor(anchor);
  return symbol ? `${samePath(path)}#${symbol}` : samePath(path);
}

/**
 * The changes of the anchors of a note since its last check, as text a session reads: a line with
 * the anchor, then its lines that left ("- ") and came ("+ "), with each secret masked. The text
 * of the check is the file at `verified_at_commit`, and only when it is the text the check saw:
 * for an anchor with a hash, the hash of that text must match, and an anchor with no hash must
 * have no filter. Else the anchor is in `unknown`: a check of text that no commit holds, no
 * commit, a filter, a binary or too large file, a symbolic link at the commit, or a file that is
 * outside the checkout once its links are followed. The text is cut at
 * `max` characters with "\n..." in them. The text at the commit is the blob as git stores it, with
 * no filter. Each anchor costs two git calls, and three with no hash, so the work stops when the
 * text is full, after `anchorsMax` anchors, or at `deadline` (a `performance.now()` time) with `late` set.
 */
export function changedLines(note: { anchors: string[]; anchor_hashes?: AnchorHashes; verified_at_commit?: string }, changed: string[], root: string, max: number, read: AnchorReader = anchorReader(), anchorsMax = Infinity, deadline = Infinity): ChangedLines {
  const result: ChangedLines = { text: "", unknown: [], late: false };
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
    // The hash reads through a link, but no text from outside the checkout is shown.
    if (!inCheckout(root, full!)) {
      result.unknown.push(anchor);
      continue;
    }
    const hash = note.anchor_hashes?.[anchor];
    let atCommit: string | null | Late;
    try {
      atCommit = commit ? textAt(root, commit, path, false, deadline) : null;
      if (atCommit !== null && hash === undefined && hasFilter(root, path, deadline)) atCommit = null;
    } catch (error) {
      if (!(error instanceof Late)) throw error;
      atCommit = error;
    }
    if (atCommit instanceof Late) {
      result.late = true;
      break;
    }
    const then = atCommit;
    const known = then !== null && then.length <= PREVIEW_MAX_CHARS && now.length <= PREVIEW_MAX_CHARS && !BINARY.test(then) && !BINARY.test(now) && (hash === undefined || hashText(then, symbol) === hash);
    // The secrets go before the diff, so a key over several lines is still seen whole.
    // The masks are those of a tool's output: code says `password = "x"` with a value of any length.
    const before = known ? hashedLines(maskToolText(then), symbol) : null;
    const after = known ? hashedLines(maskToolText(now), symbol) ?? [] : null;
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
