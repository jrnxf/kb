// One lock for every command that writes the store. A command takes `.state/git-lock` from its first
// read to its last write, so two commands never plan on the same files. The first step inside the lock
// is to settle the journal of an Apply or an undo that a stopped process left. A journal that kb cannot
// settle stops the command before it writes, and the error names the files that need a hand fix.

import { recover } from "./audit-journal.ts";
import { type Final, settle } from "./audit.ts";
import { KbError } from "./note.ts";
import type { Store } from "./store.ts";

/** The lock stayed taken for the whole wait. */
export class LockBusy extends KbError {}

/** Run `fn` under the store's lock, after a left-over journal is settled. A call inside another one takes no second lock. */
export function locked<T>(store: Store, what: string, fn: () => T): T {
  if (store.holdsLock()) return fn();
  const box: { value?: T } = {};
  const ran = store.withGitLock(() => {
    recover<Final>(store, (final) => settle(store, final));
    box.value = fn();
    return true;
  });
  if (!ran) throw new LockBusy(`cannot ${what}: another kb command holds the store's lock. Try again in a moment.`);
  return box.value as T;
}
