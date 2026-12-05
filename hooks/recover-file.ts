// What a recovery reads of a past session: the masked conversation, with the commits since it
// ended and the notes an earlier recovery of it saved. `kb-transcript <session>` (for /kb:recover)
// and the automatic recovery (hooks/recover-run.ts) both write this text. The automatic one gets
// the least text that a save needs (`least`): nobody reads along, so less text can leak.

import { maskSecrets } from "../cli/secrets.ts";
import { type UnsavedSession, isDir } from "../cli/session.ts";
import { type Store, git } from "../cli/store.ts";
import { readConversation } from "./transcript.ts";

/**
 * The commits made since the session ended, newest first, under a line that says where.
 * /kb:recover reads them to see what work is finished. The directory of a finished run is often
 * gone: the main checkout of its repo then says what landed there. With neither, they are not known.
 */
function commitsSince(mark: UnsavedSession, least: boolean): string {
  const own = [mark.cwd, mark.root].find(isDir);
  const dir = own ?? (isDir(mark.main) ? mark.main : undefined);
  if (!dir) return "Commits in that directory since it ended:\nnot known: the directory is gone";
  // A subject is text that kb did not write. With `least`, only how many there are.
  if (least) {
    const count = git(dir, "rev-list", "--count", `--since=${mark.ended}`, "HEAD");
    return `Commits ${own ? "in that directory" : "in the main checkout of its repo, as the directory is gone,"} since it ended: ${count.ok && count.out ? count.out : "not known"}`;
  }
  const log = git(dir, "log", "--oneline", "-30", `--since=${mark.ended}`);
  const where = own ? "in that directory" : `in the main checkout of its repo (${dir}), as the directory is gone,`;
  return `Commits ${where} since it ended:\n${log.ok && log.out ? log.out : "none"}`;
}

/**
 * The notes that an earlier /kb:recover of this session wrote, as its mark names them. A search
 * can miss a note that says the fact in other words, so the second recovery gets the list and
 * adds no twin. A note that went to the trash since then stays in the list, so it does not come back.
 */
function savedBefore(store: Store, ids: string[] = [], least = false): string {
  const lines = ids.flatMap((id) => {
    const note = store.find(id);
    return note ? [`${note.id}${note.trashed ? " (in the trash)" : ""}${least ? "" : ` | ${note.title}`}`] : [];
  });
  return lines.length > 0 ? lines.join("\n") : "none";
}

/** The line over the notes that loaded in the session. The prompt of the run names it. */
export const LOADED_HEAD = "Notes that loaded in this session:";

/**
 * The text a recovery reads, and how much the session holds. Throws when the transcript cannot be
 * read. The caller must not name its path: the raw transcript holds tool output.
 * With `least`, for the automatic recovery: the number of commits and not their subjects, the ids
 * of the notes saved before and not their titles (the run reads one with `kb show`), and no next
 * tool call after an error.
 * `loaded`: the notes that loaded in the session, with their titles, for the run to judge.
 */
export function conversationOf(store: Store, mark: UnsavedSession, { least = false, loaded = [] }: { least?: boolean; loaded?: { id: string; title: string }[] } = {}): { text: string; prompts: number; chars: number; failed: number } {
  // A session that went on after a checkpoint: what came before it is saved, so only the rest is read.
  const conversation = readConversation(mark.transcript, false, mark, { nextCall: !least });
  // A commit subject is text that kb did not write, so the head is masked as the turns are.
  const head = maskSecrets(
    [
      `# Session that ended ${mark.ended} in ${mark.cwd}\n`,
      ...(mark.since ? [`It ran /kb:save at ${mark.since}, and what came before is saved. Below is only what it said after.\n`] : []),
      `${commitsSince(mark, least)}\n`,
      `Notes that an earlier recovery of this session saved:\n${savedBefore(store, mark.notes, least)}\n`,
      ...(loaded.length > 0 ? [`${LOADED_HEAD}\n${loaded.map((n) => `${n.id} | ${n.title}`).join("\n")}\n`] : []),
    ].join("\n"),
  );
  return { text: `${head}\n${conversation.text}`, prompts: conversation.prompts, chars: conversation.chars, failed: conversation.failed };
}
