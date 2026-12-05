// The temp folders of the headless runs. A run records its folder, so a later run can remove the
// folder of one that ended with no cleanup.

import { lstatSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";

/** The name of the folder of a recovery run starts with this. It holds the masked conversation. */
export const RECOVER_TMP = "kb-recover-";
/** The name of the folder of an audit run starts with this. */
export const AUDIT_TMP = "kb-audit-";

/**
 * Remove the folder that a dead run left, by the path on its record. The record is a file, so kb
 * trusts the path only when it can be such a folder: a real folder, not a link, of this user,
 * directly in the system temp folder, with the prefix of its kind of run. Any other path stays.
 * The removal takes a link inside the folder away and never what the link points to.
 */
export function removeLeftDir(path: unknown, prefix: string): void {
  if (typeof path !== "string") return;
  try {
    if (resolve(path) !== path || dirname(path) !== realpathSync(tmpdir()) || !basename(path).startsWith(prefix)) return;
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return;
    rmSync(path, { recursive: true, force: true });
  } catch {
    // gone already, or not removable: the OS clears it later
  }
}
