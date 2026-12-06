// Scope resolution: which repo id does a directory belong to?

import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { slugify } from "./note.ts";
import { git, type Store } from "./store.ts";

export interface RepoInfo {
  /** Repo id, or null when the path is not inside a git repo. */
  scope: string | null;
  root: string | null;
  head: string | null;
}

/**
 * Turn a remote URL into host/owner/name, so SSH and HTTPS clones match.
 * Returns null when the URL has no host (a local path remote).
 */
export function normalizeRemote(url: string): string | null {
  let rest = url.trim();
  if (!rest) return null;
  const hasProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(rest);
  if (hasProtocol) {
    rest = rest.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    if (url.toLowerCase().startsWith("file://")) return null;
  } else if (!/^[^/@]+@[^/:]+:/.test(rest) && !/^[^/:]+\.[^/:]+:/.test(rest)) {
    return null; // a plain filesystem path
  }
  rest = rest.replace(/^[^/@]+@/, ""); // user@
  if (hasProtocol) rest = rest.replace(/^([^/:]+):\d+\//, "$1/"); // host:port/
  else rest = rest.replace(/^([^/:]+):/, "$1/"); // scp form host:path
  rest = rest.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/{2,}/g, "/").toLowerCase();
  const parts = rest.split("/").map((part) => part.replace(/[^a-z0-9._~-]/g, "-")).filter(Boolean);
  if (parts.length < 2 || parts.some((part) => part === "." || part === "..")) return null;
  return parts.join("/");
}

/**
 * The main checkout of the repo that has a checkout at `root`. All worktrees of a repo share one
 * common git dir, and the main checkout is the folder around it. For the main checkout itself,
 * and for a repo with no main checkout (a bare one), it is `root`.
 */
export function mainCheckout(root: string): string {
  const common = git(root, "rev-parse", "--git-common-dir");
  let main = root;
  if (common.ok && common.out) {
    const commonDir = resolve(root, common.out);
    if (basename(commonDir) === ".git") main = dirname(commonDir);
  }
  try {
    return realpathSync(main);
  } catch {
    return main; // keep the unresolved path
  }
}

/** True when the checkout at `root` is a linked worktree: its git dir is not the common one. */
export function linkedWorktree(root: string): boolean {
  const dirs = git(root, "rev-parse", "--git-dir", "--git-common-dir");
  const [own, common] = dirs.out.split("\n");
  return dirs.ok && !!own && !!common && resolve(root, own) !== resolve(root, common);
}

/**
 * Resolve the scope for a path.
 * With an origin remote: the normalised remote. Without one: the directory name of the main
 * checkout (worktrees share it), recorded in local.json so the id can be pinned after a rename.
 * `record: false` reads local.json and never writes it: a hook on every Read must not add an alias
 * for each scratch repo the agent looks at.
 */
export function resolveRepo(path: string, store: Store, options: { record?: boolean } = {}): RepoInfo {
  const none: RepoInfo = { scope: null, root: null, head: null };
  const top = git(path, "rev-parse", "--show-toplevel");
  if (!top.ok || !top.out) return none;
  const root = top.out;
  const head = headOf(root);

  const remote = git(root, "config", "--get", "remote.origin.url");
  const fromRemote = remote.ok ? normalizeRemote(remote.out) : null;
  if (fromRemote) return { scope: fromRemote, root, head };

  // No usable remote. All worktrees share one common git dir, so key on the main checkout.
  const main = mainCheckout(root);

  const local = store.local();
  const known = local.aliases[main];
  if (known) return { scope: known, root, head };
  const scope = slugify(basename(main)) || "repo";
  if (store.exists() && options.record !== false) {
    try {
      // Another process may have written an alias since the read above: it wins.
      const alias = store.updateLocal((fresh) => {
        fresh.aliases[main] ||= scope;
      }).aliases[main];
      return { scope: alias || scope, root, head };
    } catch {
      // the alias is a convenience, never a reason to fail
    }
  }
  return { scope, root, head };
}

/** The commit that a checkout has out now, as `head` is written, or null when it has none. */
export function headOf(root: string): string | null {
  const found = git(root, "rev-parse", "--short", "HEAD");
  return found.ok && found.out ? found.out : null;
}

/** The newest commit of a checkout at or before a time, as `head` is written, or null. */
export function commitAt(root: string | null, time: string): string | null {
  if (!root) return null;
  const found = git(root, "log", "-1", "--format=%h", `--before=${time}`);
  return found.ok && found.out ? found.out : null;
}
