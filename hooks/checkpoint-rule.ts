// The lines that tell the agent when to save by itself. Their own file, so a test can import them
// without running the SessionStart hook.

/**
 * When the agent starts a save by itself. A rule, not a notice: it must hold for the whole
 * session, also after a compaction, and a notice that does not fit is left out. The save writes
 * unconfirmed notes, and kb lists each write with its undo in `kb status`. /kb:clear stays the
 * user's: a clear cannot be taken back.
 */
export const CHECKPOINT_RULE =
  'Once per breakpoint, save by yourself: when a task landed or the context is large, and the session learned something worth saving, run the kb:save skill with the argument "auto". Say nothing about it after, unless it wrote or skipped a rule in a repo file: then say that in one line. Not while you wait on CI or a review you must act on, and not after a save with nothing since. Never run /kb:clear: only the user clears.';

/** At the start after a compaction that came after the last save. What came before is in the summary only. */
export const COMPACTED_RULE =
  'kb: this session was compacted with no save since, so what it learned before lives only in the summary. If the summary holds a lesson worth saving, run the kb:save skill with the argument "auto" now, then go on with the task.';
