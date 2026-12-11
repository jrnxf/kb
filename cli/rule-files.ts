// The instruction files that kb wrote a repo rule into and that nobody committed. kb never
// commits or stages such a file, and the skill text that tells the agent to leave it out of its
// commits lives only in the session that wrote the rule. After a /clear, a new session or a
// compaction, nothing tells the agent, and a later `git add -A` sweeps the rule into an unrelated
// commit. So each write leaves a record, and a session start checks the records of its repo.
// Per machine, in .state/, never committed: the paths and the checkouts differ per machine.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { type Store, gitWithin, withLock, writeAtomic } from "./store.ts";

const FILE = "rule-files.json";
const LOCK = "rule-files-lock";

interface RuleFile {
  /** The repo id of the checkout, or null when the repo has no remote. */
  scope: string | null;
  /**
   * The top folder of the checkout that the rule was written in, at the end of its links. A start
   * matches a record by this folder, so a file of a repo nested in another checkout is only its own
   * repo's. A record from an older kb has none, and matches by path.
   */
  root?: string;
  /** The file at the end of its links, as an absolute path. */
  path: string;
  /** The hash (sha256, hex) of the file as kb left it. */
  hash: string;
  /** When kb wrote the rule. */
  at: string;
}

function read(store: Store): RuleFile[] {
  try {
    const parsed = JSON.parse(readFileSync(store.statePath(FILE), "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter((r): r is RuleFile => typeof r?.path === "string" && typeof r?.hash === "string") : [];
  } catch {
    return []; // no record yet, or a broken file: the next write starts it again
  }
}

/** Change the records under the lock of this machine. A lock that stays taken leaves them as they are. */
const update = (store: Store, change: (records: RuleFile[]) => RuleFile[] | null): void => {
  withLock(
    store.statePath(LOCK),
    () => {
      const next = change(read(store));
      if (next) writeAtomic(store.statePath(FILE), `${JSON.stringify(next)}\n`);
    },
    { waitMs: 500, staleMs: 10_000 },
  );
};

/**
 * kb wrote a rule into `path`, a file of the repo `scope` whose checkout is at `root`: keep the file and a hash of it. A second
 * write to the same file replaces the record. Returns false when there is nothing to record: no
 * file, or a record that kb cannot keep. It does not throw.
 */
export function recordRuleFile(store: Store, scope: string | null, root: string, path: string, now = new Date()): boolean {
  try {
    if (!store.exists()) return false;
    const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
    const top = realpathSync(root);
    update(store, (records) => [...records.filter((r) => r.path !== path), { scope, root: top, path, hash, at: now.toISOString() }]);
    return true;
  } catch {
    return false;
  }
}

/** The path of `file` inside `root`, or null when it is outside. */
const inside = (root: string, file: string): string | null => {
  const within = relative(root, file);
  return within === "" || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) ? null : within;
};

/**
 * The checkout of the record was removed (a worktree or a clone that is gone): no start can match
 * it again. Its parent folder must still be there, so a volume that is not mounted keeps its records.
 */
const checkoutGone = (record: RuleFile): boolean => record.root !== undefined && !existsSync(record.root) && existsSync(dirname(record.root));

/** Where the line stops naming files: a few suffice, and the line stays short. */
const MAX_NAMES = 3;

/**
 * The line for a session start in the checkout `root`, or null. With no record for this checkout,
 * it runs no git. For each record it asks git once, with `ms` as the limit of that call, whether the
 * file still differs from HEAD (a change, a new file that git does not track, or a staged change).
 * A file that is committed, ignored or gone loses its record. A git that fails or runs out of time
 * leaves the record, and the line leaves that file out: the next start asks again. A record whose
 * checkout is gone is dropped at a start in any checkout, with no git. It does not throw.
 */
export function uncommittedRuleLine(store: Store, root: string, ms: () => number): string | null {
  try {
    if (!store.exists()) return null;
    const checkout = realpathSync(root);
    const all = read(store);
    const done: RuleFile[] = all.filter(checkoutGone);
    const here = all.filter((r) => (r.root === undefined ? true : r.root === checkout) && inside(checkout, r.path) !== null);
    const dirty: string[] = [];
    for (const record of here) {
      const within = inside(checkout, record.path)!;
      if (!existsSync(record.path)) {
        done.push(record);
        continue;
      }
      const status = gitWithin(checkout, ms(), "status", "--porcelain", "--", within);
      if (!status.ok) continue;
      if (status.out.trim() === "") done.push(record);
      else dirty.push(within);
    }
    if (done.length > 0) update(store, (records) => records.filter((r) => !done.some((d) => d.path === r.path && d.hash === r.hash && d.at === r.at)));
    if (dirty.length === 0) return null;
    const names = dirty.map((within) => (within.includes(sep) ? within : basename(within)));
    const shown = names.slice(0, MAX_NAMES).join(", ") + (names.length > MAX_NAMES ? ` and ${names.length - MAX_NAMES} more` : "");
    return `kb: ${shown} ${names.length === 1 ? "holds a rule" : "hold rules"} that kb wrote and nobody committed. Leave ${names.length === 1 ? "it" : "them"} out of unrelated commits: stage files by name, never with \`git add -A\`. Commit ${names.length === 1 ? "it" : "them"} on its own when the user asks.`;
  } catch {
    return null;
  }
}
