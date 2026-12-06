// Instruction files: the files a harness loads whole into every session, such as CLAUDE.md. A rule the
// user states belongs there, not in kb. An audit moves rules into the file of its scope: the global
// audit into the global file, a repo audit into the repo's own file.

import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, existsSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { KbError } from "./note.ts";
import { repoRoot } from "./repos.ts";
import { git, type Store, tilde, userHome } from "./store.ts";

export interface InstructionsFile {
  /** The path as the config gives it, such as ~/.claude/CLAUDE.md. */
  name: string;
  /** The file kb reads and writes: the config path with every link resolved. */
  path: string;
  /** True when the config path is a link to another file, as a dotfiles manager makes it. */
  link: boolean;
  /** True when the repo has no instruction file yet, so Apply creates it. */
  create?: boolean;
}

/** The path with the home folder written as ~, for the page and the CLI. */
export const shortPath = (path: string) => (userHome() !== "/" && path.startsWith(`${userHome()}/`) ? `~${path.slice(userHome().length)}` : path);

/**
 * The global instructions file. The configured path is often a link (a dotfiles manager links it
 * from a repo), so kb writes to the file at the end of the links, never over a link.
 */
export function globalInstructions(store: Store): InstructionsFile {
  const name = store.config().globalInstructions;
  let path: string;
  try {
    path = realpathSync(tilde(name));
  } catch {
    throw new KbError(`the global instructions file ${name} does not exist. Create it, or set globalInstructions in ${shortPath(join(store.home, "local.json"))}.`);
  }
  return { name, path, link: lstatSync(tilde(name)).isSymbolicLink() };
}

/** The files a repo can hold its rules in, in the order kb looks for them. Claude Code loads each one. */
export const REPO_FILES = ["CLAUDE.md", ".claude/CLAUDE.md", "AGENTS.md"];

/** One of REPO_FILES in a checkout, or null when nothing is at its path. */
function repoFile(root: string, name: string): InstructionsFile | null {
  const full = join(root, name);
  let link: boolean;
  try {
    link = lstatSync(full).isSymbolicLink();
  } catch {
    return null;
  }
  if (!existsSync(full)) throw new KbError(`${name} in ${shortPath(root)} is a link to a file that does not exist. Fix the link or remove it.`);
  return { name, path: realpathSync(full), link };
}

/** The other file of REPO_FILES that a file imports when it holds nothing else but headings and comments, or null. */
function onlyImports(root: string, name: string): string | null {
  const full = join(root, name);
  let text: string;
  try {
    text = readFileSync(full, "utf8");
  } catch {
    return null;
  }
  const lines = text.replace(/<!--[\s\S]*?-->/g, "").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  if (lines.length !== 1 || !lines[0]!.startsWith("@")) return null;
  // Claude Code reads an import from the folder of the file that holds it.
  const target = resolve(dirname(full), lines[0]!.slice(1));
  return REPO_FILES.find((other) => other !== name && resolve(root, other) === target) ?? null;
}

/**
 * The instruction file of a repo checkout, where a rule goes: the first of REPO_FILES that exists,
 * or the one it only imports. `kb instructions` and a promote both take it from here. A link is
 * resolved, as for the global file. A link to nothing stops the write: kb would write outside the
 * repo, or fail. With no file at all, Apply creates CLAUDE.md.
 */
export function repoInstructions(root: string): InstructionsFile {
  for (const name of REPO_FILES) {
    const found = repoFile(root, name);
    if (!found) continue;
    const imported = onlyImports(root, name);
    return (imported && repoFile(root, imported)) || found;
  }
  // The path at the end of every link, as for a file that exists: an undo checks that the path still leads there.
  return { name: REPO_FILES[0]!, path: join(realpathSync(root), REPO_FILES[0]!), link: false, create: true };
}

/**
 * Where a repo rule goes, and what git makes of that file, so a caller says the truth about the
 * write. `outside`: the file leads out of the checkout through a link. `tracked` and `ignored` are
 * about the file at the end of the links.
 */
export function ruleTarget(root: string): { file: string; path: string; link: boolean; exists: boolean; tracked: boolean; ignored: boolean; outside: boolean } {
  const found = repoInstructions(root);
  const within = relative(realpathSync(root), found.path);
  const outside = within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within);
  const tracked = !outside && git(root, "ls-files", "--error-unmatch", "--", within).ok;
  const ignored = !outside && git(root, "check-ignore", "-q", "--", within).ok;
  // A link that stays in the repo is named by the file at its end, as `git diff` shows it. One that leaves keeps the name of the link.
  return { file: outside ? found.name : within, path: found.path, link: found.link, exists: !found.create, tracked, ignored, outside };
}

/**
 * The instruction file of an audit scope: the global file, or the file of the checkout the audit
 * ran in. Another checkout of the same repo, such as a worktree, can hold another file.
 */
export function instructionsFor(store: Store, scope: string, root: string | null): InstructionsFile {
  if (scope === "global") return globalInstructions(store);
  const checkout = root && existsSync(root) ? root : repoRoot(store, scope);
  if (!checkout) throw new KbError(`the checkout of ${scope} is not on this machine, so kb cannot find its instruction file`);
  return repoInstructions(checkout);
}

/** The file name a moved note records in promoted_to, such as CLAUDE.md. */
export const fileName = (file: InstructionsFile) => basename(file.name);

export function readInstructions(file: InstructionsFile): string {
  if (file.create) return "";
  try {
    return readFileSync(file.path, "utf8");
  } catch {
    throw new KbError(`cannot read ${file.name} (${shortPath(file.path)})`);
  }
}

/** Stop before the first note changes when the write would fail. */
export function checkWritable(file: InstructionsFile): void {
  try {
    accessSync(dirname(file.path), constants.W_OK);
    if (!file.create) accessSync(file.path, constants.W_OK);
  } catch {
    throw new KbError(`cannot write ${file.name} (${shortPath(file.path)})`);
  }
}

/**
 * What a write did. "written": the file has the new text. "exists": a file is at the path of a create now, so kb left it.
 * `{ linkFailed }`: the hard link failed with this error code, so kb created no file.
 */
export type Written = "written" | "exists" | { linkFailed: string };

/**
 * Write the file of a resolved path, so a link to it stays a link and the file gets the new bytes.
 * A file that kb creates is written only where no file is, and only whole.
 */
export function writeInstructions(file: InstructionsFile, content: string): Written {
  if (!file.create) {
    replaceFile(file.path, content);
    return "written";
  }
  // The whole text goes to a file next to it, which a hard link then puts at the path. The link fails where a file is.
  // Where a hard link fails for another reason, kb creates no file: any other create could leave a short file, or take away
  // a file that the user saved at the same moment.
  const temp = join(dirname(file.path), `.${basename(file.path)}.kb-${process.pid}-${randomBytes(4).toString("hex")}`);
  let made = false;
  try {
    const fd = openSync(temp, "wx");
    made = true;
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, file.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "an unknown error";
      return code === "EEXIST" ? "exists" : { linkFailed: code };
    }
    return "written";
  } finally {
    // Only this call's own file goes, also after a short write. A file left here is clutter, never a reason to take back a rule on disk.
    if (made) {
      try {
        rmSync(temp, { force: true });
      } catch {}
    }
  }
}

/**
 * Write a file whole or not at all: the bytes go to a file next to it, which then takes its place.
 * A crash leaves the old file. The new file keeps the old one's mode. `path` must be the file
 * itself, not a link to it, or the link would become a plain file.
 */
export function replaceFile(path: string, content: string): void {
  const mode = existsSync(path) ? statSync(path).mode & 0o7777 : undefined;
  const temp = join(dirname(path), `.${basename(path)}.kb-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(temp, content, mode === undefined ? {} : { mode });
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export interface Insertion {
  content: string;
  /** The lines above the new lines, at most `context` of them, for a diff. */
  above: string[];
  /** The new lines, a new heading with them when the section did not exist. */
  added: string[];
}

interface Heading {
  /** The line where the heading starts. A setext heading's text is on this line, its underline on the next. */
  at: number;
  /** The heading's last line: the same line for `## Style`, the underline for a setext heading. */
  last: number;
  level: number;
  text: string;
}

/** A heading's words, without the marks that only format them: `## **Style**` is the section Style. */
const words = (text: string) => text.replace(/[*_`]/g, "").trim().toLowerCase();

/** `---`, `***` or `___`, with spaces between the marks or not. */
const thematicBreak = (line: string) => /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);

/** A line that cannot be the text of a setext heading: a list item, a quote, a break, or a blank line. */
const notSetextText = (line: string) => !line.trim() || /^\s*([-*+]|\d+[.)])\s/.test(line) || /^ {0,3}>/.test(line) || thematicBreak(line);

/**
 * The lines that are not markdown text: YAML front matter at the top of the file, and fenced code
 * blocks with their fence lines. A `#` line there is not a heading, and a rule there is not a rule.
 */
function code(lines: string[]): boolean[] {
  const out = lines.map(() => false);
  let i = 0;
  if (lines[0] === "---") {
    const close = lines.findIndex((line, j) => j > 0 && (line === "---" || line === "..."));
    if (close !== -1) for (; i <= close; i++) out[i] = true;
  }
  let fence: string | undefined;
  for (; i < lines.length; i++) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
    if (fence) {
      out[i] = true;
      if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && !mark[2]!.trim()) fence = undefined;
    } else if (mark && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) {
      // A backtick line with another backtick after it is inline code, not a fence.
      out[i] = true;
      fence = mark[1];
    }
  }
  return out;
}

/** The headings of a markdown file: ATX (`## Style`) and setext (`Style` over `---`), outside code. */
function headings(lines: string[]): Heading[] {
  const skip = code(lines);
  const out: Heading[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (skip[i]) continue;
    const line = lines[i]!;
    // A closing run of # needs a space before it, so `## C#` is the section C#.
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx) {
      out.push({ at: i, last: i, level: atx[1]!.length, text: atx[2] ?? "" });
      continue;
    }
    const under = lines[i + 1];
    const before = i === 0 ? "" : lines[i - 1]!;
    if (under !== undefined && !skip[i + 1] && !notSetextText(line) && !before.trim() && /^ {0,3}(=+|-+)[ \t]*$/.test(under)) {
      out.push({ at: i, last: i + 1, level: under.trim()[0] === "=" ? 1 : 2, text: line.trim() });
      i++;
    }
  }
  return out;
}

/**
 * The lines of a file, each with its own line end, so an edit keeps the ends it does not touch.
 * The last line keeps the end the file had, or gets \n.
 */
function toLines(content: string): { lines: string[]; ends: string[] } {
  const body = content.replace(/(\r?\n)+$/, "");
  if (!body) return { lines: [], ends: [] };
  const last = content.slice(body.length).startsWith("\r\n") ? "\r\n" : "\n";
  const raw = body.split("\n");
  return {
    lines: raw.map((line) => line.replace(/\r$/, "")),
    ends: raw.map((line, i) => (i === raw.length - 1 ? last : line.endsWith("\r") ? "\r\n" : "\n")),
  };
}

/**
 * True when the file already holds the rule outside code: its lines, one after the other, with the
 * spaces at each end ignored. Apply then does not add it twice.
 */
export function hasRule(content: string, rule: string): boolean {
  const { lines } = toLines(content);
  const skip = code(lines);
  const want = rule.trim().split(/\r?\n/).map((line) => line.trim());
  return lines.some((_, i) => want.every((line, j) => !skip[i + j] && lines[i + j]?.trim() === line));
}

/**
 * Add a rule at the end of a section: after its last line that is not blank, before the next
 * heading of the same level or higher. A section that does not exist is added at the end of the
 * file as a level 2 heading. With no section, the rule goes at the end of the file. The new lines
 * take the line end of the line above them, so a file with CRLF gets CRLF.
 */
export function insertRule(content: string, rule: string, section?: string, context = 3): Insertion {
  const { lines, ends } = toLines(content);
  const added = rule.trim().split(/\r?\n/);
  section = section?.replace(/^#+\s*/, "").trim() || undefined;
  let at = lines.length;
  let block = added;
  if (section !== undefined) {
    const all = headings(lines);
    const start = all.findIndex((h) => words(h.text) === words(section!));
    if (start === -1) {
      block = [`## ${section}`, "", ...added];
      if (lines.length > 0) block = ["", ...block];
    } else {
      const head = all[start]!;
      at = all.slice(start + 1).find((h) => h.level <= head.level)?.at ?? lines.length;
      while (at > head.last + 1 && lines[at - 1]!.trim() === "") at--;
    }
  } else if (lines.length > 0 && lines[lines.length - 1]!.trim() !== "") {
    block = ["", ...added];
  }
  const eol = ends[at - 1] ?? ends[0] ?? "\n";
  const out = [...lines.slice(0, at).map((line, i) => line + ends[i]), ...block.map((line) => line + eol), ...lines.slice(at).map((line, i) => line + ends[at + i])];
  return { content: out.join(""), above: lines.slice(Math.max(0, at - context), at), added: block };
}

/**
 * One rule that an Apply added to a file, as whole lines with their line ends, and the line right
 * above and right below it. The store keeps nothing else of the file, so an undo takes out only a
 * block that still has the lines of the rule and the same neighbours.
 */
export interface Splice {
  inserted: string[];
  /** The line above the rule. Missing when the rule is at the top of the file. */
  above?: string;
  /** The line below the rule. Missing when the rule is at the end of the file. */
  below?: string;
  /** The last line of the file had no line end, and the Apply gave it one. The undo takes it off again. */
  eofAdded?: true;
  /** The lines of the rule itself, without the heading that the Apply may have added. The rule must be in the file once, or the undo leaves it. */
  rule?: string[];
  /** The notes that the rule holds: they are marked as moved to the file. The rule stays while one of them does. */
  notes?: string[];
  /** A copy of the splice of an earlier Apply, which kb wrote: this Apply found the rule in the file and wrote nothing. */
  carried?: true;
}

/** The lines of a text, each with its line end, so the lines joined again are the text. */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** The splice that turns `before` into `after`: the lines in the middle, once the lines both share at each end are cut off. */
export function spliceOf(before: string, after: string): Splice {
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  let inserted = b.slice(start, b.length - end);
  const changed = a[start];
  let eofAdded = false;
  // A file with no line end at its last line: the Apply gave that line one, and the rule starts below it.
  if (changed !== undefined && !changed.endsWith("\n") && start === a.length - 1 && inserted[0]?.startsWith(changed) && /^\r?\n$/.test(inserted[0].slice(changed.length))) {
    eofAdded = true;
    start++;
    inserted = inserted.slice(1);
  }
  const above = start > 0 ? b[start - 1] : undefined;
  const below = b[start + inserted.length];
  return { inserted, ...(above !== undefined ? { above } : {}), ...(below !== undefined ? { below } : {}), ...(eofAdded ? { eofAdded: true as const } : {}) };
}

/** How many times `want` is in `lines`, one line after the other, with the spaces at each end ignored. Code blocks count too. */
function countLines(lines: string[], want: string[]): number {
  let n = 0;
  for (let i = 0; i + want.length <= lines.length; i++) if (want.every((line, j) => lines[i + j]!.trim() === line.trim())) n++;
  return n;
}

/**
 * Take the splices back, the last one first. A splice goes only where all of its inserted lines are
 * still in the file, whole and unchanged, one after the other, only when that is the one place in
 * the file that has them, and only when the line above and the line below are the ones that the
 * Apply saw, exactly: a neighbour that an earlier splice of the same Apply put there counts as any
 * other line, so an edit of it keeps the rule next to it. A receipt with the rule's own lines also
 * needs those lines in the file once, so a copy of the rule outside the generated heading is a
 * duplicate. `gone` counts the rules whose lines the file has nowhere: an earlier undo or the user
 * took them out, or the user edited them. `kept` holds the splices of the rules that the file still has, in a
 * place that does not match: lines that the file has twice, or a rule that the user moved.
 * `staying` are splices of the same Apply whose rules stay in the file: a neighbour may be past
 * the lines of one of them, as the Apply may have put that rule there after this one. Such a block
 * is passed only where the Apply put it, by its own recorded neighbour, so a rule that the user
 * moved there does not count. A heading that the Apply added stays while a staying rule is under it.
 * `needs` are the rules of notes marked as moved to the file: a block whose removal would leave a
 * line of one of them nowhere in the file stays, in `needed`, with the notes that need it.
 */
export function unsplice(content: string, splices: Splice[], staying: Splice[] = [], needs: Need[] = []): { content: string; removed: number; gone: number; kept: Splice[]; needed: { splice: Splice; notes: string[] }[] } {
  let removed = 0;
  let gone = 0;
  const kept: Splice[] = [];
  const needed: { splice: Splice; notes: string[] }[] = [];
  staying = [...staying];
  for (const splice of [...splices].reverse()) {
    const { inserted, above, below, eofAdded, rule } = splice;
    const lines = linesOf(content);
    const own = rule && rule.length > 0 ? rule : inserted;
    if (own.length === 0 || countLines(lines, own) === 0) {
      gone++;
      continue;
    }
    const at: number[] = [];
    for (let i = 0; i + inserted.length <= lines.length; i++) if (inserted.every((line, j) => lines[i + j] === line)) at.push(i);
    const i = at[0]!;
    const end = i + inserted.length;
    const under = at.length === 1 ? nextTo(lines, end, 1, below, staying) : false;
    if (at.length !== 1 || nextTo(lines, i - 1, -1, above, staying) === false || under === false || countLines(lines, own) !== 1) {
      kept.push(splice);
      continue;
    }
    // A staying rule-only block right under this one sits in the section that this splice added: only the rule's own lines go.
    const next = under[0];
    const sole = next !== undefined && next.rule !== undefined && next.rule.length > 0 && next.inserted.length === next.rule.length;
    const ends = rule && rule.length > 0 && rule.length < inserted.length && rule.every((line, j) => inserted[inserted.length - rule.length + j]!.trim() === line.trim());
    const head = sole && ends && inserted.slice(0, inserted.length - rule!.length).some((line) => /^#{1,6}\s/.test(line)) ? inserted.length - rule!.length : 0;
    const left = [...lines.slice(0, i + head), ...lines.slice(end)];
    if (eofAdded && end === lines.length) left[i - 1] = left[i - 1]!.replace(/\r?\n$/, "");
    const after = left.join("");
    const lost = needs.filter(({ lines: want }) => want.some((line) => hasRule(content, line) && !hasRule(after, line))).map(({ id }) => id);
    if (lost.length > 0) {
      // The block stays where the Apply put it, so a rule next to it can still go.
      needed.push({ splice, notes: lost });
      staying.push(splice);
      continue;
    }
    content = after;
    removed++;
  }
  return { content, removed, gone, kept, needed };
}

/** A note marked as moved to a file, and the lines of its rule. */
export interface Need {
  id: string;
  lines: string[];
}

/**
 * The line at `at` is `want`, or it is once the staying splices that start there, going in `step`,
 * are passed. Returns the splices passed, in order, or false. A staying block is passed only when the line
 * on its near side is the neighbour that the block recorded, so it is where the Apply put it.
 */
function nextTo(lines: string[], at: number, step: 1 | -1, want: string | undefined, staying: Splice[]): Splice[] | false {
  for (const passed: Splice[] = []; ; ) {
    if (lines[at] === want) return passed;
    const near = lines[at - step];
    const block = staying.find(({ inserted, above, below }) =>
      inserted.length > 0 && (step === 1 ? above : below) === near && inserted.every((line, j) => lines[step === 1 ? at + j : at - inserted.length + 1 + j] === line));
    if (!block) return false;
    passed.push(block);
    at += step * block.inserted.length;
  }
}
