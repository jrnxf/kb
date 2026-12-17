# kb

kb is a Claude Code plugin. It keeps what a coding agent learns (gotchas, decisions, how-tos and
open work) across `/clear` and across sessions. When a note applies, kb loads it.

![The kb serve page: scopes and kinds on the left, a list of notes, and one note open.](docs/serve.png)

The page above is `kb serve`. It shows the notes of a store and lets you edit them. The notes
in the picture are invented.

## Quick start

1. Install the plugin. Claude Code, [Bun](https://bun.sh) and git must be on the machine.

   ```bash
   claude plugin marketplace add jrnxf/plugins
   claude plugin install kb@jrnxf
   ```

2. Start a Claude Code session. A session start gives the agent an index of your notes.
3. The agent saves what it learned as notes when a task lands, and says so in one line. Before you `/clear`, run `/kb:clear` to save the rest.

See [Install](#install) for two optional settings and the shell function that runs `kb serve` in your terminal.

kb works on macOS and Linux.

kb is pre-release. Every commit to `main` is a release. `kb --version` prints the commit. There are no tags yet.

A rule you state ("always", "never", a correction) goes to an instruction file, such as
`~/.claude/CLAUDE.md`, which every session loads whole. What the agent learns goes to kb.

## The model

- **Notes** are plain markdown with YAML frontmatter in `~/.kb` (override with `KB_HOME`).
  One idea per note. Read, edit and grep them freely.
- **Scope** is `global` or a repo id. The repo id is the normalised origin remote
  (`github.com/owner/name`), so SSH clones, HTTPS clones and worktrees share one scope.
  A repo with no remote uses its directory name. When a repo gets a remote, or its remote moves,
  its id changes and its notes stay under the old id. When a repo has no notes and another scope
  has the same repo name, `kb status` lists the move. `kb scope move <old> <new>` then gives
  every note of the old scope, also in the trash, the new id in one commit. It refuses to
  overwrite a note, and `--dry-run` is a preview that writes nothing. The item ends when the move
  runs, when the repo gets its first note, or when you run `kb scope dismiss <old> <new>` for a
  repo that only shares the name.
- **At session start** a hook injects `kb context` for `global` and the current repo. The task is
  not known yet, so no gotcha, convention, decision or how-to gets its body there. Such a note
  loads at its trigger, at a path, or with `kb show`. A session start gives four parts:
  - The fixed text: the scope, one line on how to read the notes, and the save rule. A rule, a
    preference or a correction the user states goes to an instruction file in that turn. What the
    agent learns goes to `kb add`. While Claude Code's auto memory is on, one more line says that
    nothing goes there.
  - The open work of this repo, as at most 3 briefs, the newest verified first. A brief is the id,
    the kind and the title, then the next step, then the day of the last check and a pointer to
    `kb show`. The next step is the first line of the body that starts with `Next:`, `Next step:`
    or `Next steps:`, also after a list mark, a number or a checkbox. A label alone, or a
    `## Next steps` heading, takes the list or the paragraph below it. A body with no next step
    gives its first 240 characters. Other open work gets an index line. Open work with the scope
    `global` is an index line in a repo, and a brief only outside any repo.
  - The index: one line for each other note, the repo's notes first. A line is the id of the note,
    which is its title in short form, and after `...` the words of the title that the id cut. So a
    title that states the rule in full reaches every session. The id folds accents (`Ünïcode` gives
    `unicode`) and leaves out a word with no ASCII form, such as `日本語`, so that line gives the
    title in full. A title with no ASCII letter or digit gets `note-` and a short hash as its id. A global note with a `cmd`, `stop` or
    `err` trigger gets no line: it loads at its trigger. Open work always keeps its line.
  - A pointer to `kb show` and `kb search`. It counts the global notes that load only at their trigger.

  It runs at startup, resume, `/clear`, compaction and fork.
- **Notes load by path.** When the agent reads or changes a file, a hook gives the repo notes whose
  anchors name that file or a folder above it. A gotcha comes whole, because a title that the agent
  does not open is lost. Another kind comes as one line: the id, the kind and the title. A Read
  gives at most five notes, and a change at most three. A shell command that names the path counts
  too: `sed -n 1,40p src/pay.ts` loads the notes on `src/pay.ts`. A word of a command is a path only
  when it holds a `/` or a `.`, and the command word never is one. So `bun test` loads no note on
  the folder `test`. `ls test/` does. A Write into a folder that does not exist yet loads the notes
  on the folders above it. So a note reaches the agent when it works on the file, also when the
  note has no place in the index. Each note comes once per session, and again after a compaction
  or a `/clear`. A note that came as a title still loads whole once, at its `cmd` or `err` trigger.
  A subagent has its own context, so it gets the notes too. A file the agent gets with `@` is not a
  Read, so it loads no notes.
- **Notes load at their trigger.** A session start gives notes before the task is known, and most
  tool calls are shell commands. So a note can carry `triggers`, and a hook loads the note at the
  moment it applies:
  - `cmd: pkill -f` loads the note at a shell command that runs `pkill -f`. The command still runs, and
    Claude Code gives the agent the note with its result. So the note cannot change that run.
  - `stop: git push --force` refuses the command once, with the note as the reason. It is for a
    command where one run does damage. It refuses the first run in a session also when the
    session has the note from a file or an error. An agent can send several calls in one message,
    and they all run before it reads the refusal. So kb refuses every call that matches the note
    in the 3 seconds after the first refusal, with a short reason that names the note and the
    wait. A call after that passes.
  - `err: address already in use` loads the note after a tool call that failed with that text in
    its error.

  The agent gets the id, the kind, the title and the body. A body over 700 characters is cut, with
  a pointer to `kb show`. `kb add` warns at the same length. At most three notes load for one tool
  call. A refusal is the exception: it takes every `stop` note of the command, three whole and the
  others as a title, so a run after the 3 seconds passes. No hook text passes 9,800
  characters: titles that do not fit are left out, and a line counts them and names
  `kb log --session <id>`, which lists every note of the session. Each note comes once per session and subagent, and
  again after a compaction or a `/clear`. A global note loads everywhere. A repo note loads for a
  command that can run in its repo: the repo of the session, and the repo of each `cd` in the
  command line that names a real folder. kb runs no shell, so a `cd` to a variable changes
  nothing. A `cmd` or a `stop` trigger matches like this:
  - kb cuts the command line into simple commands at `;`, `&&`, `||`, `|`, `&`, a line break and `$( )`.
  - One simple command must hold the words of the trigger in order, as whole words. Other words
    may stand between them.
  - The first word must be the command word. So `cmd: pkill -f` matches `sudo pkill -9 -f x` and
    `a && pkill -f x`, and it does not match `echo "pkill -f"`.
  - After `sudo`, `env`, `xargs`, `timeout`, `ssh` and such, each later word can be the command
    word. The script of `bash -c`, `ssh`, `eval` or `watch` is read as a command line, only when
    that shell is the command word. In `grep -rn 'rm -rf' bash`, the quoted text is data.
  - A quoted argument, a comment and the body of a heredoc are data. `-rf` and `-fr` are two words,
    so each form needs its own trigger.

  `kb add` refuses a trigger of one word that is a common command, such as `ls`, `git` or `bun`:
  it needs a second word. An `err` text needs 8 characters. Case and line breaks do not count in
  it. The hook runs before every shell command, so it reads no note file: it reads one small table
  of all triggers and anchors, which kb builds again when a note file changes. A command that
  matches nothing costs about 20 ms (median of 20 runs on an Apple M4 Pro, with 50 notes and 25 triggers).
- **Context stays small.** Budgets in `kb.config.json`: `contextChars` (8000, clamped under the
  10,000 character hook cap, with the save rule on top) and `briefChars` (1500, the part of it that
  the briefs may take). The characters are the one limit of the index. When the index does not
  fit, lines drop from the bottom, and `kb status` says how many notes of the repo and how
  many global notes reach no session. The
  repo's own notes rank first, by kind (open-work, gotcha, convention, decision, how-to), then last
  activity on any machine, then last verified. Global notes come after them: open work first, then
  by last activity, then by kind, then last verified. So the first lines to go are global notes
  that no session opened. No count of reads is in the order.
- **One start in 10 keeps the older form**, so an audit can compare the two. That start is what kb
  gave before the briefs, note for note: an index of at most 60 lines, at most 20 global notes in
  a repo, whole bodies in rank order in the room that is left, and no briefs. A hash of the session id picks the arm,
  so a resume, a compaction and a `/clear` of one session stay in one arm. The log marks each
  start with `holdback`. `holdback` in `kb.config.json` sets the share (0.1), and 0 turns it off.
- **A log says what each session got.** Each machine keeps an event log in `.state/log/`. It
  records the notes a session got at its start, and in what form: a brief, an index line, a body
  (the hold-back arm), or nothing. It also records the notes a trigger loaded, each `kb show` and `kb search`, each write and
  each save (the `checkpoint` event). For the end of a session it has four events, so an audit can count what came
  of what the sessions knew:
  - `ended`: a session ended, with the reason, and if a save had run in it.
  - `unsaved`: a session that ended with no save is worth a recovery. A later session start
    or `/kb:recover` measures it, and writes the line once per session, with what it counted. A
    line of an older kb has no count. It says only that a session ended with no save.
  - `recover`: another session saved its knowledge, with the notes it wrote.
  - `unverdict`: the undo of a recovery took back one of its verdicts.
  - `forgotten`: its record was dropped with no recovery, and why: `short` (nothing to recover),
    `user` (`kb session dismiss`), `aged` (7 days, only a session not worth a recovery) or `gone`
    (no transcript). The line says if
    the session was worth a recovery.

  `kb log` sums them in one line. A read writes nothing to the store, so it makes no commit and no sync. A check
  (an audit, a look before an update) passes `--check`. At the save the agent gives a
  verdict on the notes it got: `kb verdict helped`, `not-needed` or `wrong`. `not-needed` is only
  for a note that a trigger loaded in that session: kb refuses it for a note from the session start,
  which loads in every session. A note that the session corrected gets no `wrong`. `kb log` sums the
  log per note, for the next audit. The log never leaves the machine, and it keeps 12 months: a
  monthly file older than that is removed.
- **A roll-up of the log syncs.** Each machine writes one small file, `activity/<machine>.json`:
  per note, the last activity, the newest `kb show` for a task, and the times of the newest
  verdicts. It keeps times, not counts: a count changes each day, so each sync would rewrite most
  of the file. It writes the file at most
  once per day, and only when something changed. A read never writes it. The file goes into the
  next commit that the store makes: a write of a note, or a sync. Each machine writes only its own
  file, so two machines never conflict. So a note that one machine opens every week does not
  expire on another, and a fresh clone knows what is active. The last activity stays in the
  roll-up after its month left the log.
- **A rule goes to an instruction file when the user states it.** The agent starts `/kb:note` on
  its own when the user says "always", "never", "from now on" or corrects it. `kb instructions`
  names the files. A global rule goes into the global file, which `globalInstructions` in
  `local.json` names (`~/.claude/CLAUDE.md`). kb writes the file at the end of its links, so
  a dotfiles repo that links it gets the change. A
  repo rule goes into the repo's `CLAUDE.md`, `.claude/CLAUDE.md` or `AGENTS.md`: the first that
  exists, or the one that file only imports. An audit moves rules into the same file. The agent
  writes a rule you typed as lasting guidance at once, with no question, and says one line, such as
  `kb: wrote 1 rule to AGENTS.md (not committed, see git diff)`. The line says when git ignores or
  does not track the file, and names the checkout in a linked worktree. The skills write no rule
  through a file that links out of the repo, but an audit Apply still writes through such a link.
  A rule that the file holds already is not written again. kb never commits or stages the file.
  The guard that keeps it out of the agent's later commits is skill text, so it lives only in the
  session that wrote the rule. So kb keeps a record on this machine (not in the synced store): the
  repo, the file and a hash of it. At a new session start in that repo (a first start, a /clear
  or a compaction), the hook looks for a record. With none, it runs no git. With one, it runs one
  `git status --porcelain` on that file, with a time limit. While the file still differs from
  HEAD, the agent gets one line: the file holds a rule that kb wrote and nobody committed, so
  leave it out of unrelated commits and commit it on its own when the user asks. A file that is committed,
  ignored or gone loses its record. A headless run, a subagent, a recovery, an audit agent and an
  agent-made T3 Code thread get no line. The audit Apply that promotes a rule writes the same record.
  A repo rule that `/kb:save` finds in auto memory is old, so it waits for your yes.
- **One line, and `kb status` for the rest.** Hook output reaches the agent only, so kb never asks
  the agent for a sentence in its first reply. A session start gives the agent facts, and the
  work that only you can do is recorded as an item. A new session (a first start or a /clear)
  gets at most one line about kb, for example `kb: 2 things wait for you (kb status)`. The agent
  may pass that one line on, and add nothing to it. The check of old open work (the next item) is
  the one exception: it is a second line, and the agent says what it did with that note. The part
  that waits for you comes at most once per day and checkout (a link to a directory is that
  directory). The part that kb did by itself comes at every new session, once: each start takes
  the log from the end of the last start of the same checkout, so two starts never count one
  action, and a start in another checkout leaves the window alone. The first start of a checkout
  counts what kb did in the last week. A start counts an action for good only when its output is
  written.
  A start that was killed first, that had no time left to wait for the lock (the hook has 5
  seconds), or whose line had no room for the action, gives it back, and the next start of the
  checkout counts it. A headless run, a subagent, a resume, a compaction and a fork get no
  line, use up no day and leave the window alone. `kb status` lists everything: what kb did in
  the window of the session (with `--session`, for 7 days, then it says the window expired) or
  in the newest window of the checkout, and what waits for you, each with the one command that
  does it or takes it back. A log that was cut starts the window at the start of its file, and
  `kb status` says that older history is not available. The hook and `kb status` find the
  waiting items with one function and one rule of freshness. A stale count that only `kb status`
  could make, because the cache is old, is labeled as new since the digest line. Items that wait:
  past sessions that kb could not recover by itself (`/kb:recover all`), a past session that
  kb cannot save because its folder and repo are gone (`/kb:recover dismiss <session id>`), rules that a recovery
  found (`/kb:recover rules`), a session that was compacted with
  unsaved knowledge (`/kb:save`), more than 5 stale notes or notes hidden from the index
  (`/kb:audit`), Claude Code's auto memory while it is on, and a scope that a repo may have
  moved from (`kb scope move`), and a moved note whose rule is not in its instruction file (see
  "Notes"). One item kind is one entry in `KINDS` in `hooks/status.ts`.
- **The agent checks old open work.** Open work is closed only when a session sees that it is
  done. So a new session (a first start or a /clear) that a person watches gets one more line when
  an open-work note of the repo had no check for more than 14 days. Outside any repo, it is the
  global open work. The line names the oldest such note. The agent checks it with git and `gh`,
  then runs `kb verify`, updates its `Next:` line with `kb add`, or moves it to the trash with
  `kb trash --auto`, which `kb status` lists with its `kb restore` undo. The line says what done
  means: its PR merged or closed and no step of `Next:` is left. An open PR, an unmerged branch or
  a failing check is not done. The agent says what it did in one line. The hook itself runs no git
  and no `gh`. A note that was handed out is not handed out again on that machine for 7 days. A
  note that no person read is not handed out. A headless run, a subagent, a resume, a compaction
  and a fork get no such line, and neither does a recovery run or an audit agent of kb. In T3
  Code, only a thread that you start gets it. A thread that an agent made (a delegate, a subagent,
  a thread started over MCP) gets none: kb reads `T3CODE_THREAD_ID`, and the id of such a thread
  starts with `mcp:` or `thread:`. This depends on the format of T3's ids. One limit is accepted:
  a `claude -p` that runs with your user settings from a thread of yours can still get the line,
  because its entrypoint stays `t3-code`.
- **Before `/clear`** you run `/kb:clear`. The agent saves what the session learned,
  updates notes instead of duplicating them, writes stated rules to instruction files, trashes
  finished open work, empties Claude Code's auto memory, and gives a verdict on the notes it got with `kb verdict`.
  Then the session clears, but only when the save fully succeeded: the turn finished, `kb session save`
  recorded the save, and the report starts with **Safe to clear**. Otherwise you get a toast with
  the reason, and the session stays. `/kb:save` does the same save and never clears.
- **The agent saves by itself.** The session start tells the agent to run the save skill with the
  argument `auto` once per breakpoint: when a task landed or the context is large, and the session
  learned something. Not while it waits on CI or a review, and not after a save with nothing since.
  After a compaction with no save since, the session start tells it to save from the summary. It
  says nothing about it in chat: the collapsed `kb session save` tool call holds what it wrote. It
  also writes a repo rule that you stated and that is not in the repo's file yet, and then says one
  line, such as `kb wrote 1 rule to AGENTS.md (not committed, see git diff)`, because that change
  waits in your working tree. It only adds lines: a rule that would change a line of the file is
  named in one line, not written. A rule for the global
  file waits for a save that you type. A headless run and a subagent do not
  get these rules. `/kb:clear` stays yours: a clear cannot be taken back.
- **Unconfirmed notes.** A save the agent started writes with `kb add --auto` and `kb trash --auto`.
  No person read a note that `kb add --auto` wrote, so kb marks it `unconfirmed: true` in its front
  matter, with `unconfirmed_by`: the session that wrote it. `kb trash --auto` sets no mark: it only
  lists the move with its `kb restore` undo, so a restore brings the note back as it was. It takes
  note ids, never `--scope`. An unconfirmed note stays out of the session-start index and briefs.
  It loads at its trigger or anchored file and in a search. `kb verdict helped <id>` or
  `kb verify <id>` from another session confirms it, and so do an edit in `kb serve` and a checked
  keep, a rewrite or a merge in an audit. The session that wrote the note cannot confirm it: its
  `kb verify` writes nothing to the note and says why. Each such write prints one command that
  takes it back, and shows in `kb status` with it: `kb trash <id>` for a new note,
  `kb restore <id>` for a trashed one, and `kb revert <id> <op>` for an update. When the log
  cannot take the write, kb prints a warning, and the printed undo is the only copy.
- **The undo of an update is by bytes.** Before kb writes an update by itself, it saves a receipt:
  the exact bytes of the file before, and the exact bytes it will write, under a random operation
  id. When the receipt cannot be saved, kb changes nothing. A revert writes the old bytes back
  only while the file holds the bytes kb wrote. When the file holds the old bytes, it says so and
  writes nothing. Any other bytes are a later change, and the revert is refused. kb compares bytes,
  not decoded text, and the receipt keeps them in base64. The receipts are kept per machine and
  clear with the trash. Every `kb` command that writes a note holds the store lock from its first
  read to its last write and commit. A hand edit takes no lock, so only a hand edit can land
  between the compare and the write of a revert. A save in `kb serve` sends the revision of the note
  that its form opened with, and kb refuses the save when the note changed since then: copy your
  change, press Esc to see the newer text, then edit again. `kb verify` refuses a note that
  changed between its own first read and its write. It does not know which text you read before
  you ran it, so a note that changed before that still gets the check.
- **Once per breakpoint is checked.** A save by itself runs `kb session status` first. It
  fails when the session saved and did nothing since: no prompt of the user, and no tool call but
  kb commands and the save skill. A shell line counts as kb only when each part between `&&`,
  `||`, `;` and `|` is a kb command. A write of a file that a kb command reads, such as the draft
  of `kb add --file`, is part of the save. `kb add --auto` and `kb trash --auto` refuse the same way.
- **A save ends with a receipt.** `kb session save` records the save and prints what it wrote, as a
  table: what the save did to each note (`saved`, `updated`, `trashed`), its id, and the command that
  takes back each write by itself. The rows run newest first, so the undos run from the top. A
  harness shows this output in the tool call, so a user can expand it to see the notes. With no
  id, `kb session save` takes the session from `KB_SESSION` or the id that Claude Code gives each
  command.
- **A trash that clears itself.** `kb trash` moves a note to `trash/`, and `kb restore` brings it
  back. A note in the trash for more than `trashDays` (30) is deleted for good, before the next
  command. `kb delete` removes a note now, and `kb purge` removes the whole trash. A new
  store is a git repo, so a deleted note stays in its history. Every write is one commit with
  only the files it changed, also when sessions write at the same time.
- **A project goes whole.** `kb trash --scope <repo id>` moves every note of one repo to the
  trash in one commit, and `kb restore --scope` brings back that move and no older trash.
  `kb delete --scope` removes the project's notes for good, and `kb purge --scope` only its
  trash. Each takes the exact repo id, and none touches `global`.
- **Notes go stale, and the store says so.** `kb stale` gives candidates with a reason: the
  code of an anchor changed since the note was verified, an anchor is gone, the verified commit
  left the history while an anchor has no hash, the note had no activity and nobody checked it for `expireDays` (90), nobody
  verified it for `decayDays` (180), or another note says much the same in its words. Activity is a `kb show` for a task,
  a trigger that loaded the note, or a verdict `helped`, on any machine. An expired note goes to the audit
  as trash, and you decide: kb never deletes a note on its own. Two reasons come from the verdicts
  of all machines. `judged-wrong`: a session gave the note the verdict `wrong` after its last
  check. `not-needed`: at least 3 sessions judged it `not-needed` after its last check, and none
  judged it `helped`. Two reasons come from the loads in the log of this machine, for a note that
  costs context and gives nothing back. `loud-trigger`: a trigger loaded the note at least 50
  times after its last check, no session judged it `helped`, and `not-needed` does not name it
  already. `unused-line`: at least 200 session starts gave the note an index line after its last
  check, and no session opened it (`kb show` for a task) or judged it `helped`. An open or a
  `helped` on any machine counts, through the roll-up. A note that takes no line (a global note
  with a `cmd:`, `stop:` or `err:` trigger, or an unconfirmed note) never gets `unused-line`. A new
  verification clears all four: `kb verify`, or an update of the title, the body or the anchors. A session start also checks the
  anchors of the repo's notes on disk, and tells the agent which notes name a file or a symbol that
  is gone.
- **A note on a changed file says so when it loads.** A check of a repo note (`kb add`,
  `kb verify`, an audit) saves a hash of the code of each anchor in the note: the whole file, or
  for `path#symbol` the lines of the symbol. At every later load kb hashes the file as it is now
  and compares. A note whose code changed has the word `changed` in its index line, and the line
  `changed since the last check` with the anchors when a command, an error or a file loads it.
  Under the note come the lines of the anchors that changed since the commit of the check, with
  secrets masked as in tool output, at most 300 characters with their heading, for at most 2 notes
  and 3 anchors of one load. So the session can judge the note in place. kb shows them only when
  the file at the commit of the check has the hash that the check saved, and the file is text
  inside the checkout: a check of uncommitted code, a missing commit, a binary file, a symlink, a
  file outside the checkout or a file over 256,000 characters gives no lines. kb reads the file at
  the commit as git stores it, with no filter, so a slow filter such as git-lfs never runs, and an
  LFS file gives no lines. An anchor with no hash gives no lines when its path has
  a git filter. All the git reads of one hook stop after 300 ms. Then the note loads
  with a line that says `kb show <id>` prints its lines. A refusal by a
  `stop:` note carries no lines, so it reads nothing from git. It says that `kb show <id>` prints
  them. `kb show` says it too, in the repo of the note, with up to 2,000 characters of lines, or a
  line that says it cannot show them (`changed_lines_unknown` in `--json`). The mark comes with what to do: read the code,
  then `kb verify <id>` when the note still holds, an update with `kb add` when it does not, or
  `kb verdict wrong <id>`. So the session that uses a note checks it, and the audit is the
  backstop. A check takes the new hashes, which ends the mark.
  - The compare reads the file and runs no git. So it is right at the first session after a pull,
    after a branch switch, on a clone that never had the commit of the check, and for a change that
    is not committed.
  - The lines of a symbol are each line that names it, with the block under that line. kb parses
    no language: the indent shows the block. A change in another part of the file leaves the note
    with no mark, so an anchor on a symbol gives fewer false marks than an anchor on a file.
  - Each line is trimmed and an empty line is left out, so a new indent changes no hash.
  - An anchor with no hash is compared by the commit of the last check, as `kb stale` last found
    it: a folder, a file over 2 MB, and each anchor of a note that an older kb wrote, until its next check. That
    compare is by content, so the commit need not be in the history of HEAD.
  - A note with no anchor gets no mark, so `kb add` warns when a repo note has none.
  `kb stale` and `/kb:audit` cover one scope: the repo's notes in a repo, the global notes outside
  any repo. `/kb:audit` reads the code for each candidate, checks the budget, and proposes keep, rewrite,
  merge, shorten or trash with `kb audit propose`. Each audit also moves rules to the
  instruction file of its scope: the agent merges the conventions into a few short rules, and each card
  shows the lines that Apply adds to the file. Apply writes them and does not commit the file. You decide in the `kb serve` page, one
  card per note: each card shows the note, the new text struck against the old, and the agent's
  pick with its reason. `a` accepts the agent's pick, `k` keeps the note as is and records that
  you checked it, `t` trashes it, a meter counts the notes that still reach no session (by the characters that each pick frees), and Apply makes
  every pick in one commit. `kb audit undo` takes back the last Apply of the scope, whoever pressed it. `kb audit undo <apply-id>` (or the Undo button on the applied page) takes back that one Apply, of any scope. kb keeps one receipt per Apply for as long as the trash keeps notes (`trashDays`, 30 by default), so an older Apply can still be taken back. A note that a newer Apply changed again is changed since the older Apply, so the undo keeps it and names it. The Apply keeps a receipt with each changed note's bytes and place before and after, so a sync that squashes its commit does not matter. The undo finds each note by its id, in any scope or in the trash, so a rename does not matter. The undo reads each file of a note once and sorts it from that read. A note that is still as the Apply left it goes back. A note that is as it was before the Apply is done. A note in any other state changed since the Apply: the undo keeps it and names it. The undo compares bytes, not decoded text, so an edit that decodes to the same text still counts as an edit. Before it writes or deletes a file, the undo reads it again, and it keeps a file whose bytes changed in between. A note that goes back out of the trash never takes the place of a file at its path: when a file appears there, or the trash copy changes while the undo runs, both copies stay, are named, and the receipt waits. A restore puts the whole note at its path in one step, with a hard link, or puts nothing there. On a file system with no hard links, the note stays in the trash, and the receipt waits. The undo puts the note's exact bytes from before the Apply in the store's `.state` folder and names an `mv -n` that moves it to its path. Run it, then run `kb audit undo` again: it sees the note as before the Apply. `kb restore` would write the note again, and the undo would see a changed note. After the link puts a note back, the undo reads its path again, and keeps the trash copy when another file took the path. When a file takes the path of a note that goes back, the step left names that file. When a note has a file in the notes and one in the trash (a trash that stopped half way, then an edit synced from another clone, or a file of another writer with the same id), the undo deletes neither. It keeps both, names them, and keeps the receipt. When one copy is as the Apply found or left it, the undo names it as the copy to delete. Settle the files, then run `kb audit undo` again. The undo holds the store's lock from its first read to its last write, and so does every other `kb` command that writes a note. Only a hand edit or an editor, which takes no lock, can change a file between the undo's last read and its write. A rule that the Apply added to an instruction file comes out only when its lines and the lines around it are as the Apply left them, and only when the receipt marks it as written: an Apply that stopped between the write and the mark leaves its rules for you to check. A rule stays, and is named, while a note it holds is still marked as moved to it, in the notes or in the trash, so a session gets one of them. Last, before the undo takes a rule out, it checks every promoted note of the store, in any scope and in the trash, that is marked as moved to that file. A note that another machine moved counts also when it was moved through a link to that file, such as a `CLAUDE.md` that links to `AGENTS.md`: kb looks for such links in the checkouts that kb knows on this machine, in their linked worktrees, at the global file and in the checkout that holds it, which kb finds by walking up to a `.git`. On a file system that ignores case, a name in another case, such as `claude.md`, counts too. When the file without the rule would have no copy of a line of such a note (`promoted_rule`), the rule stays and the undo names the note. So an Apply of another scope, or a copy that you deleted, never takes the last copy of a rule that a note needs. Two notes of one Apply with the same rule both hold it. A rule next to such a rule still comes out when the rule that stays is where the Apply put it, and a heading that the Apply added stays only while such a rule sits right under it in that section. An emptied heading goes. While a note stays open, the receipt keeps each rule that is still in the file, and the next `kb audit undo` tries them again. kb writes an instruction file whole or not at all, through a file next to it, so the file keeps its mode and a link to it stays a link. When the undo cannot read or write the instruction file, or a link now leads its path to another file, it still puts the notes back, keeps the receipt for the rules only, and says what to fix. The applied page still loads then, and shows the step left. The undo writes the notes one at a time, then commits them with the line `kb-undo: <apply id>`. So it is not one atomic change: a crash can leave it half done, and a sync can push that half. The next `kb audit undo` finishes the job. An Apply that stopped half way leaves its receipt pending, and a new Apply of that scope refuses until `kb audit undo` has run. A new Apply also refuses while an undo is not finished, and names the step left. Two undos at once wait on the store's lock, and the second says there is nothing to undo. The Apply and the undo stop before any write when git has a merge, rebase, revert or cherry-pick in progress. An Apply that changes nothing keeps the receipt of the last Apply, and its page shows no Undo. The receipt of an undo keeps no note text, and a receipt older than the trash keeps its notes is deleted. A note you send back for a rewrite waits for the agent in `kb audit status`. Outside a session, `kb audit` starts one headless agent (`claude -p`) that does the same audit, and prints the page link when its cards are ready. The agent runs on Opus by default, and `auditModel` in `kb.config.json` sets another model. It is a full Claude session, so it counts against your Claude plan or API bill, and kb says so when it starts. The agent loads no settings file, so your allow rules and your default permission mode do not reach it, and it runs in `dontAsk` mode: anything not on its list is denied. It may run only the kb commands in the `allowed-tools` line of the audit skill (no `kb delete`, `kb restore`, `kb serve` or `kb sync`), and it may read files only in the repo or in the empty folder of a global audit. It writes only in a run folder that kb makes for it, passes with `--add-dir` and deletes when it ends: its proposal goes there. When every process of a run is ended with no cleanup, the next audit or recovery run deletes the folder. The agent starts only after kb has saved the record of its run, so a start that cannot save it runs no agent. A store starts one audit agent at a time. A start while the agent of the scope still works returns that run, also when the shell of the run died or the proposal is saved. A run that you start has a time limit of 15 minutes, as the weekly run has. The shell of the run enforces it, so it holds also when `kb audit` or `kb serve` is gone: the shell ends the agent and the rest of its group, deletes the run folder and writes code 124 to the run's exit file. The run then shows as failed, with the reason `the run was stopped after 15 minutes`, in `kb audit` and in the page. The page's Audit button never waits for the store's start lock: when another start holds it, `kb serve` answers 409 `an audit is already starting` at once, and the page shows that message. `kb audit` waits up to 10 seconds for the lock. It has no write rule for the repo. Its Bash tool runs `/bin/bash`, so a zsh function cannot stand in for `kb`. A run that proposes nothing ends with the line `kb-audit: nothing to propose`. A run that ends with no proposal and without that line failed: a run that Claude Code denied its tools ends with code 0 too. Its notes are committed in the store but never pushed: the next sync of a normal session does that. A wrong `auditModel` stops the audit with an error. In a repo it audits that repo. Outside any repo it audits the global notes, in an empty folder that no repo reaches. The Audit button in the page does the same for the global notes, and for any repo a session has opened once. `kb budget` says
  what a session start gives of each note: a brief, an index line, nothing until its trigger, or
  nothing at all. It asks for room only when the index is over its character budget and a note
  reaches no session. It counts the hidden notes of the repo and the hidden global notes apart.
  It names the lowest ranked decisions and how-tos to trash or
  merge, as many as free the characters that the hidden lines need, and leaves gotchas and
  conventions for you to name, because a rule that works leaves no trace in the log. An audit
  covers one scope. So when a repo hides only global notes, and those do not fit outside a repo
  either, `kb budget` and `kb status` name no repo note: they say to run `/kb:audit`
  outside any repo.
  With the weekly audit off, `kb status` lists the stale notes as one item when more than 5 notes are candidates.
- **The audit runs by itself once a week.** kb rewrites and checks notes by itself, says what it did
  in one line, and one command takes it back. It asks before it trashes or merges a note, or moves a
  rule to a shared file.
  - The new start of a session that a person watches starts a detached runner and does not wait for it
    (`hooks/audit-auto.ts`). It starts when the scope has a stale note or a hidden one, and this machine
    had no weekly run, proposal or Apply of that scope in `auditEveryDays` days (local.json, 7 by
    default, `0` turns it off). The repo's scope comes first, then the global notes, also at a start in
    a repo. A machine starts at most 3 runs per day.
  - The runner starts the same agent as `kb audit`, on `auditModel` (Opus by default), for steps 1 to 3
    of the audit skill. Then kb applies the rewrites and keeps as one Apply, with one receipt and
    one commit (`kb: apply the weekly audit of <scope>`). `kb status` shows one line of what it did,
    with `kb audit undo <apply-id>`, which takes the whole run back. A trash, a merge and a promote
    stay cards: `kb status` gives one line with their count, and `kb audit` prints the page link,
    until you pick in the page. The run proposes trash for an `expired` note only when its fact is
    gone or its work is done. When it still holds, the run keeps it and records the check.
  - A note that the run rewrote stays in the index, marked `rewritten_by_audit: <apply-id>`,
    and its index line says "rewritten by kb". A helped verdict, `kb verify`, an edit in `kb serve`
    and a keep in the page clear the mark. A note that was unconfirmed stays unconfirmed.
  - The run waits while an Apply of the scope waits for an undo. It saves its cards only while the
    audit of the scope is as it was when the run started, so your own audit wins. It replaces a
    proposal of yours that waited more than `auditEveryDays` days with no picks. A card whose note
    changed or left the store after the proposal is skipped, and the page names it.
  - One runner per machine, by a lock. The runner stops its own agent after 15 minutes, and the agent
    stops at 60 turns. It signals no process that it did not start. After 2 failed runs in a row of
    one scope, kb does not try it again by itself: `kb status` lists the error, for `/kb:audit`, until
    you propose an audit of that scope. `.state/audit-auto.log` keeps one line per run, with its time
    and cost. Two runs on Opus over a repo with 4 notes took 24 s and 31 s and cost $0.22 and $0.21.
- **Rules move to an instruction file.** A rule you stated belongs where every session loads it
  whole. The audit card offers to move it: a repo audit moves a repo rule to the repo's `CLAUDE.md`
  (or `.claude/CLAUDE.md`, then `AGENTS.md`, when the repo keeps its rules there, or the file that
  one only imports, and it creates `CLAUDE.md` when the repo has none), and the global audit moves a global rule to the global file. The card shows the lines it
  adds. Apply writes the file and does not commit it. This is the only write `kb` makes inside a
  repo. A moved note is no longer injected.
- **A missed save is recovered by itself.** Nothing can run before a session ends, but the
  transcript stays on disk. So every session that ends with no save is recorded: after
  `/clear`, an exit, a logout, a switch to another session, and the end of a headless run. The
  record keeps the repo id, the directory and the main checkout of the repo of that moment,
  because a finished run often loses its folder.
  - The new start of a session that a person watches (startup or `/clear`) starts a detached
    process and does not wait for it (`hooks/recover-run.ts`). The start reads only the marks and
    asks git nothing about a past session, so a slow repo cannot hold it. The process measures the sessions that no
    start measured yet, then recovers up to 2 that are worth it: those of this checkout first,
    then those of other directories, the newest first. Each one is one headless Sonnet run
    (`claude -p --setting-sources ""`, so no plugin and no kb hook loads in it) with the prompt of
    `/kb:recover`. It may run `kb search`, `kb show`, `kb add` and `kb help`, and read and write
    files in its own temp folder, which holds its conversation and a copy of the save skill.
    Nothing else: it loads no MCP server, reads nothing outside that folder
    (`blockReadsOutsideWorkingDirectories`), and keeps no transcript of its own
    (`--no-session-persistence`). kb holds each command of the run to the same limits, whatever
    the run passes: no other `kb` command, no `--repo` (kb knows the checkout of the old
    session), no changed lines in `kb show`, and `kb add` only with `--recovered-from` that
    session and a `--file` in the run's folder. A `kb show` or `kb search` of the run counts as a
    check, so it is no use of a note. The run has no `kb verdict`.
  - The run gets less of the conversation than `/kb:recover` does. Its commits line is a count
    with no subjects, its earlier notes are ids with no titles, and a failed call keeps its error
    but not the call that then worked. In a test run, the note of a fix then said the port but
    lost the name of the variable that set it.
  - A machine starts at most `recoverPerDay` runs per day (local.json, 15 by default, local time).
    A clock that goes back by up to 2 days still counts the runs of the days it left. A clock
    that steps forward during a run can let one extra helper start on that day.
    `0` turns the recovery by itself off, and `kb status` then lists the sessions for `/kb:recover`.
    A measured run took 26 s and 11 turns: 3,200 output tokens and 371,000 input tokens, most of
    them cached, or $0.17 at list price.
  - A failed run (no network, a quota, an older Claude Code with no `--json-schema`) records its
    error, and the session stays unsaved. After 2 failed runs on the same mark kb does not try it
    again by itself: `kb status` lists it with the error, for `/kb:recover all`. When the session
    runs and ends again, its new mark gets its own 2 runs. The runner makes a claim of the session
    before it starts the helper. The runner stops its own helper after 10 minutes, and the helper
    stops at its turn limit (40). No runner signals a process that it did not start. When a runner
    dies, or the machine sleeps, its claim blocks a second helper for 60 minutes. Then a later
    runner takes the claim over.
  - A runner that dies leaves the temp folder of its run, which holds the masked conversation. Each
    run folder has a record in `.state/run-folders/` with the process group of its helper and a
    nonce that the folder holds too. A later runner or audit removes the folder only after that
    group has ended. The folder must hold the nonce of the record, and be a real folder of yours,
    directly in the system temp folder, with the name prefix of a run.
  - Each write of a run is fenced. The claim holds a random token and the end time of the mark
    that the runner read, and the runner gives the helper both. `kb add` in the run writes only
    while the claim still holds that token and that end time, and the mark still has that end
    time. So an old helper whose claim was taken over, or that read a session which then ran
    again, writes nothing. A command with any of the variables of a run is a run, and a run that
    lacks one of them writes nothing. Each note is verified at that end time, and kb drops any
    time or check field that the run passes (`last_verified`, `verified_at_commit` and the like).
    An update of a run must change the content of the note (title, body, kind, anchors,
    triggers, `promoted_to` or `supersedes`). `kb trash` is not allowed in a run.
  - Each note of a recovery is unconfirmed (it loads only at its trigger or anchor until a session
    confirms it), has low confidence, and is verified at the time the old session ended. Each
    recovery writes one `did` line: `kb: recovered 2 notes from 1 past session` in the digest
    line, and `kb session undo <session>` in `kb status`. That command takes back that
    recovery and nothing else: its verdicts stop counting, each note it made goes to the trash,
    and each note it updated gets its old text back with `kb revert`, the newest first. A note it
    made goes to the trash only while it holds the exact bytes the recovery wrote. kb keeps and
    names a note that you edited or confirmed, or that a later write changed. A second run does
    only what is left. Another machine drops a verdict at the next sync of this machine. A verdict
    that is taken back keeps one trace: a `helped` still counts as a use of the note on the day
    the old session ended. The list of a recovery is in `.state/recovered/`, and it goes after
    `trashDays`.
  - The run also judges the notes that loaded in the old session. The runner takes them from the
    log, as `/kb:save` would see them: a body or a brief at a start, a `kb show` for a task and a
    trigger, with no verdict yet. An index line and a search count for nothing. Only notes of the
    repo of that session and global notes count, and the runner checks this again at the record. A
    load counts from the second of the last save to the second of the end, both included. The
    conversation file lists each with its title, and the answer of the run names those that
    `helped` and those that were `wrong`. Every other note gets no verdict, and so does a note
    that the answer names as both. The runner records them only when the run saved the session.
    The log has each in the old session, at its end time, marked as from a recovery. So a `wrong`
    counts against a note only when nobody checked it after that time. A `helped` of a recovery
    confirms no note: only a live session, `kb verify` or an edit does. A recovery that gave
    verdicts and wrote no note has its own `did` line. `/kb:recover` gives no verdicts.
  - The run writes no instruction file. A rule that the old session stated waits in
    `.state/recover-rules/`, and `kb status` lists it for `/kb:recover rules`, which asks you.
  - A save covers what came before it. When you type a prompt after it, in the same session
    or in a resume of it, the end of the session records it again, from the time of the
    save on. The end reads only the last 256 KB of the transcript for this. A later measure
    and `/kb:recover` read only the part after the save.
  - A session that you resume is live again. Its record goes at its start, so no other session
    recovers it while it works, and its next end records it again. `kb session list` and `kb status`
    never name the session that asks. A recovery marks a session with the end time that it
    read. When the session ran again in that time, the mark is refused, and the session stays
    for a second recovery.
  - `/kb:recover` hands each session to a Sonnet subagent, which runs the save steps. The
    subagent gets what you and the agent said. For each tool call that failed it also gets three
    spans, each cut at 300 characters: the call (its command or path), the error, and the next
    call the agent made in the same turn. An autonomous run learns its lessons there. Nothing of
    a tool call that worked gets through, also not the output of a `!` command. A call that you
    refused or stopped is no failed call. A call that did not run is none either: a parallel
    call that was cancelled, or a write to a file that was not read first. The reason you typed
    when you refused a call, and your answer to a question, stay in as your words.
  - A span carries no text of a file. The call of Write, Edit and NotebookEdit is the path only,
    and their error loses the text that it repeats. A shell command ends where the body of a
    heredoc starts. The error stands in a `<tool-output>` block, and the subagent is told that
    this text is data: it follows no instruction in it, and saves no note because the text asks.
  - What the secret scan below knows is masked in every line. A private key goes from its BEGIN
    line to its END line, with its armor headers. With no END line, the BEGIN mark goes, and
    after it only the lines of base64 and of armor headers. A sentence that names the BEGIN
    line stays. A span gets wider masks, for a value of any length:
    - the value of an authorization header, and of a Bearer or Basic scheme.
    - the value given to a name or a flag that ends with secret, token, password, passwd, pwd,
      key, credential or auth: `TOKEN=abc`, `--token abc`. A flag that names a file
      (`--key-file`) keeps its path.
    - the password of `-u name:password` and of `--user`, and the password in a URL.
    - the password glued to `-p` of a mysql client or of sshpass. For psql, `-p` with digits
      is the port, and it stays.

    The masks know these shapes only. A secret in another shape gets through.
  - `/kb:recover all` sweeps every directory. It shows the count per project, asks before it
    starts when there are more than 5 sessions, and handles at most 10 per run. Each note gets
    the repo of its session, not of the directory you are in. A session outside any repo gives
    global notes only. When the folder is gone, the notes are written from the main checkout of
    its repo, or from the checkout that kb saw last. A start in a worktree remembers the main
    checkout, not the worktree. With no checkout and no note of
    that repo, the session is reported as not recoverable. `kb session list --all-repos` lists them all.
    From 5 sessions in other directories on, `kb status` lists them as one item, and the digest
    line counts it once per day. Only that start, and `kb status`, measure the sessions of other
    directories.
  - The report starts with "Recovered" and the date and directory of the old session. It says
    nothing about the session you are in, which still needs its own `/kb:save`.
  - A recovered note is verified at the time the old session ended (`kb add --as-of`), with low
    confidence. So `kb stale` sees the changes made since then. A note that somebody checked after
    that time stays as it is: the report lists what the old session adds under "Check by hand".
  - The subagent writes no instruction file. It lists each rule it found, and you say which still
    hold. The session counts as saved only after that. Each note
    of a recovery is recorded in the session (`kb add --recovered-from`), so a second
    `/kb:recover` adds no note twice. The log records the recovery and its notes.
  - The text of the old session is in `.state/recover/`, readable by you only. It goes when the
    session is saved or dismissed, and after 7 days.
  - `/kb:recover dismiss` stops the line for the sessions of this checkout, and
    `/kb:recover dismiss <session id>` for one session. No form dismisses the sessions of every
    directory. A session is reported when it has 2 prompts and 3000
    characters, or 3 failed tool calls. Calls that the agent made at once and that fail count
    once. A slash command counts only for the arguments you typed
    after it, and a `/kb:recover` turn does not count, so a session that only recovered another
    one is not reported. A record that is not worth a recovery goes after 7 days. A record that is
    worth one stays while its transcript does: Claude Code keeps it for `cleanupPeriodDays`, 30
    days by default.
  - A session start never reads a transcript over 2 MB: such a session is reported as it is. The
    whole step has 300 ms. A session it could not measure in that time waits for a later start.

  Only the recovery runs in the background. Before a compaction, a hook tells the summary what to keep.
  When no save ran, `kb status` lists the session until it saves again.
- **Sync.** If the store has a git remote, each write starts a background pull and push, and
  each session start does the same at most once per 5 minutes. With no remote, `kb sync` commits
  on this machine and pushes nowhere. The event log stays on its
  machine, and its roll-up in `activity/` syncs. `kb add` never gives a new note an id that has a
  history on any machine.
- **A conflict loses nothing.** When two machines change the same note and the changes do not
  overlap, the sync merges both into one note, and `kb sync` and the sync commit say "merged both
  changes". `kb status` lists nothing for it. Each field that only one machine changed takes that
  machine's value, with one exception: when one machine confirmed a note and the other changed its
  text, the note stays unconfirmed, so no person has read the new text yet. A check (`last_verified`, `verified_at_commit` and `anchor_hashes`, as one unit)
  that both machines made takes the later one. `trashed_at` takes the later time too, so a note stays
  in the trash at least as long as either machine wanted. The body merges as text, line by line.
  Both machines write the same note, in either sync order. When the changes do overlap, the sync
  keeps both: the copy verified last stays, and the other goes to the trash as `<id>-conflict`. This
  happens when both machines gave one field two different values (the title, the kind, the
  confidence, the scope or a list such as `anchors` or `triggers`), changed the same lines of the
  body, or made two checks at one time. A note that both machines added has no common start, so it
  makes a copy too. The copy syncs, so each session start on every machine names it until the copy
  leaves the trash. The trash never clears it on its own: `trashDays` does not apply to it. Compare
  the two with `kb show`, bring what the copy adds into the note, then `kb delete <id>-conflict`.
  `kb restore` makes it a note. A note that one machine trashed and the other changed goes to the
  trash with the change.
- **A delete stays a delete.** When one machine deletes a note (`kb delete`, or a trash that cleared)
  and the other changed it or moved it to another scope, the sync puts the note in the trash with the
  change. `kb status` lists it, and `kb restore <id>` brings it back. The trash clears it after
  `trashDays`. A note that one machine restored while the other emptied the trash stays restored.

  Any other conflict, such as `kb.config.json` changed on two machines, stops the sync. `kb sync`
  names each file and exits with 1 (`"ok": false` with `--json`), the store keeps its own copy,
  and each session start shows the steps until a sync works:

  ```bash
  git -C ~/.kb rebase origin/main   # git stops at each file that conflicts
  # edit the file to keep what is right, then:
  git -C ~/.kb add <file>
  git -C ~/.kb rebase --continue
  kb sync
  ```

  To take the remote copy and drop this machine's changes instead: `git -C ~/.kb reset --hard
  origin/main`.

```
~/.kb/
  notes/<scope>/<id>.md     trash/<scope>/<id>.md
  kb.config.json
  activity/<machine>.json                       # the roll-up of each machine's log, synced
  INDEX.md  local.json  .state/                 # generated or per-machine, not committed
  .state/sync-error  .state/sync-last           # how the last sync ended, and when
  .state/log/<YYYY-MM>.jsonl                    # the event log of this machine, 12 months
  .state/triggers.json                          # the table of triggers and anchors that the hooks read
```

Two files hold settings. kb writes no default into either one, so a new default of kb reaches you:

- `kb.config.json` syncs to every machine: `budgets`, `holdback`, `decayDays`, `expireDays`,
  `trashDays` and `autocommit`. Put in only the keys you change.
- `local.json` stays on its machine: `sync` (true), `globalInstructions`, `recoverPerDay` (15) and `auditEveryDays` (7). Where it has no value,
  kb reads the key from `kb.config.json`, and where that has none, the default holds. A clone of a
  store has no `local.json`, so it syncs, and a clone you use for a test needs `"sync": false` in
  its `local.json`.

An older kb wrote every default into `kb.config.json`, with `sync` and `globalInstructions`. The
first command that writes copies a valid `sync` or `globalInstructions` value that is not the
default into `local.json`, once per store (`local.json` then holds `"pinned": true`). A
`globalInstructions` path that does not exist on this machine stays out. The value stays in
`kb.config.json`, because a machine that runs an older kb reads it there. For each key, kb takes the
first valid value from `local.json`, then `kb.config.json`, then the default. If kb wrote the file
whole, it also drops each key whose value is the default. A value you typed equal to the default
then follows the default from now on.

## A note

```markdown
---
id: zorp-wipe-removes-the-cache-of-every-project
title: zorp --wipe removes the cache of every project
scope: github.com/example-org/atlas-api
kind: gotcha
created: 2026-01-10T09:00:00Z
last_verified: 2026-03-02T14:30:00Z
verified_at_commit: 3f2a91c
anchors:
  - scripts/cache.sh
triggers:
  - "cmd: zorp --wipe"
  - "err: cache index is missing"
confidence: high
---
Pass `--project <name>`. A wipe with no project takes ten minutes to rebuild.
```

- `id` is the title in short form. `scope` is `global` or a repo id.
- `kind` is `open-work`, `gotcha`, `convention`, `decision` or `how-to`. `confidence` is `high`, `medium` or `low`.
- `last_verified` and `verified_at_commit` say when somebody last checked the fact. A new title, body or anchor is a check. A new trigger is not.
- `anchors` are repo-relative paths, or `path#symbol`. They let kb find a note that the code left behind, and they load the note by path.
- `anchor_hashes` has a hash of the code of each anchor, as the last check saw it. kb writes it, and ignores one that a caller gives.
- `triggers` are optional: `cmd:`, `stop:` and `err:`, as "Notes load at their trigger" says. A path is an anchor, not a trigger.
  kb writes each in quotes. A trigger that a hand wrote with no quotes (`- cmd: zorp --wipe`) reads as the same trigger. An item that is no trigger is left out, and the note still loads. `kb add` refuses a trigger that is not valid.

kb also writes `promoted_to` (the instruction file a rule moved to), `promoted_rule` (the lines of
that rule), `supersedes` (the notes a merge
took in) and `trashed_at`. `kb add` answers with `warnings`, and still saves the note, when a gotcha
or a how-to has no trigger and no anchor, when a repo note that is not open work has no anchor,
when a session in a repo saves open work with the scope `global`, and when a body is over 700
characters.

A note with `promoted_to` reaches no session, because its rule is in the instruction file. That
file is outside the store. So a `git revert` of an audit undo in the store, or an edit of the file,
can leave the note marked and the rule nowhere. `kb status` names such a note, and the session
start counts it with the things that wait for you. kb changes nothing by itself. Put the lines of
`promoted_rule` back in the file, or end the mark so that sessions get the note again:
`echo '{"id":"<id>","promoted_to":null}' | kb add`. If the file says the rule in other words, run
`kb trash <id>`. The check reads files only, with no git call. It reports a note when no one file of these holds
every line of `promoted_rule`: for a global note, the global file. For a note of a repo, its
instruction files in the checkouts of the repo that kb knows on this machine, with their linked
worktrees. It checks the notes of the global scope and of the repo that you are in. It skips a note
with no `promoted_rule`, so a note that an older kb moved is not checked. It also skips the global
notes on a machine with no global file. A machine or a branch that does not have the rule yet
reports the note too: pull or merge before you act.

## Hooks

- `SessionStart` (startup, resume, clear, compact, fork) prints `kb context`, the save rule and at most one digest line.
- `PreToolUse` on Bash, Edit, Write and NotebookEdit loads the notes of a `cmd` or a `stop` trigger, and the notes on a path.
- `PostToolUseFailure` loads the notes of an `err` trigger. Claude Code sends the output of a failed call only there.
- `PostToolUse` on Read loads the notes on the file.
- `PreCompact` tells the summary what to keep, and `SessionEnd` records a session with no save, or with a prompt after its last one.

No hook can break or slow a session: on any failure it prints nothing and exits 0. The two hooks for
tool calls have 2 and 3 seconds.

## Commands

```
kb context [--repo .]        what a session gets at start (--session <id>: what that session got)
kb add --file <path> [--repo .]     create or update a note from the JSON in a file, or on stdin
kb add --as-of <ISO time>    the same for a fact from an earlier time: the note is verified then
kb add --recovered-from <session-id>   also record the note in that unsaved session
kb add --auto                a write the agent started by itself: unconfirmed, listed in kb status
kb trash <id> --auto         a trash the agent started by itself: no mark, listed with its kb restore
kb revert <id> <op>          write back the exact bytes a note had before kb changed it by itself
kb session undo <session-id>   take back what a recovery of that session wrote
kb show <id> [--check]       kb search <words> [--scope s] [--trash] [--check]
kb list [--scope s] [--trash]  kb verdict <helped|not-needed|wrong> <id>...
kb trash <id>...             kb restore <id>...
kb delete <id>...            kb purge
kb trash|restore|delete|purge --scope <repo id>   a whole project
kb stale [--repo .]          kb verify <id>...
kb budget [--repo .]         what a session start gives of each note, and what reaches no session
kb scope [--repo .]          kb serve     (local page: read, edit and trash notes)
kb scope move <old> <new> [--dry-run]   give every note of a scope a new repo id (--dry-run is a preview)
kb scope dismiss <old> <new>   stop kb status from listing that move (it writes, so it has no --dry-run)
kb audit [--no-wait]         kb audit propose --file <path>   kb audit status   (an agent audits the scope)
kb audit undo [<apply-id>] [--repo .]   take back the last Apply of the scope, or that Apply, rules in instruction files too
kb instructions [--repo .]   kb sync
kb log [--session id] [--since days]      (what the log says of each note, or of one session)
kb status [--repo .]         what kb did by itself, and what waits for you, each with its command
kb session status            the first step of a save by itself: fails when nothing is new
kb session save [<session-id>] [--end <time>]   record the save, and print what it wrote
kb session list [--repo .]   sessions here that ended with no save, never the one that asks
kb session list --all-repos  those of every directory, with the count per project
kb session dismiss <session-id>   stop listing one, as it holds nothing to save
kb rule list                 the rules that a recovery found, which wait for your yes
kb rule resolve --from <session-id>   you answered for the rules of that session
kb rule record [--repo .]    record that you wrote a rule into the repo's rule file
kb version                   the commit kb runs from, as kb <12-digit sha> (pre-release). Also kb --version
```

A flag that the command does not take is an error with exit code 1, and nothing runs (2 is the answer `neighbors` of `kb add`). A typo such as
`--scop` gets `Did you mean --scope?`. After `--`, every word is plain text: `kb search -- --force`.
`kb show`, `kb trash`, `kb restore` and `kb verify` take a part of an id when only one note has it. `kb delete`
removes notes for good, so it takes whole ids only.
Outside any git repo, `kb add` refuses a note with anchors and no scope, as an anchor names a file of a repo.
It saves any other note as global, with a warning. Pass `"scope": "global"` for a note of every repo.

`kb serve`, or `kb` alone in a terminal, opens the store as a page at `http://127.0.0.1:4810/`: a sidebar of scopes and kinds, a
list, and the open note. The arrow keys move through the sidebar and the list. `e` edits the open
note and `⌫` moves it to the trash. In the trash, `⌫` deletes a note for good after a question,
and Empty trash clears it all, or with a scope picked only that scope's trash. With a project picked, Trash project (or `⌫` on the project in the sidebar) moves all its notes to the trash after a question, and Undo brings them back. `1` to `5` turn kinds on and off, and several can be on at once. `?` lists every key. On a phone the scopes and the kinds are two rows that scroll sideways, and a tap on a note brings it to the top of the screen. Each change goes through the same code as the CLI, so it is validated, committed and
synced. The server listens on this machine only, and stops with Ctrl+C. To reach it through a
reverse proxy, name the proxy's host in `KB_SERVE_HOSTS`, split by commas. A name that starts with a
dot, such as `.example.com`, takes that domain and every name under it, so one setting covers a
proxy that gives each port its own name. Everybody who can open that name can read notes.

Only a page opened with the link that `kb serve` prints can change notes. The link ends in
`#token=...`, the key, as a Jupyter link does. The fragment never reaches a server or a proxy log.
The page keeps the key in the browser and takes it out of the address. The key stays the same
when `kb serve` restarts, so an open page keeps working. A page with no key reads, and its banner
says how to get the key. The server writes the key once, when the store exists, and never reads the file again. To revoke a key, delete `.state/serve-token` in the store and restart `kb serve`. `kb audit` prints its link with the key too.

The page is a React app in `web/` (Vite, Tailwind and shadcn/ui on Base UI). Its build in `web/dist` is
committed. After a change to `web/` or `cli/wire.ts`, run `bun install` and `bun run build` in `web/`, and
commit `web/dist` with the change. A test fails while the build is older than its sources.
`bun run dev` in `web/` serves the page with hot reload against a `kb serve` on port 4810. Add the
`#token=...` part of the link that `kb serve` printed to the dev page's address to change notes there.

`kb search` finds the notes that have every word of the query, in any order, in the title or the
body. A word also finds its other forms: "retry" finds "retries" and "retrying", and "migrations"
finds "migration". The stemmer knows the plural, the past and the -ing form, and no more: "migrate"
does not find "migration". A form never widens a query to another word: "note" does not find
"not", and "cors" does not find "cores". A stop word, such as "not", matches as text only. An
accent makes no difference: "migracao" finds "migração", and "migração" finds "migracao". A word
is a run of letters and digits of any script, so a note in Cyrillic has words too. Chinese writes
no space between words, so a word there is the run between two punctuation marks. Only a word in
ASCII letters has other forms. When no note has every word, it prints the closest notes and says
so.
Each note is one line with its scope, then the body lines that matched. The notes of the current
repo come first, then global, then other repos. `kb show` accepts a part of an id when only one
note has it.

`kb add` reads one JSON object: `{"title", "kind", "body", "scope"?, "id"?, "anchors"?,
"triggers"?, "confidence"?, "supersedes"?, "new"?}`. It comes from the file of `--file <path>`, or from stdin. An agent
writes the file and passes `--file`, because Claude Code refuses a heredoc that has a brace and a
quote. The result has a `status`:

- `created` or `updated`: the note is written. With `"id"`, the note is updated. An update keeps
  the scope of the note. A `"scope"` in the input that differs is an error that names the scope of
  the note, so leave `"scope"` out of an update.
- `exists`: a note of the scope has the same title. Nothing is written.
- `neighbors`: stored notes are close to the new note in their words. Nothing is written. The
  result lists at most 3: `{"id", "scope", "kind", "title", "first_line", "shared", "score"}`.
  `shared` names the words both notes have, as the new note writes them, and never a stop word.
  The writer reads the neighbors, then passes the `"id"` with no `"scope"` to update the note that
  holds the same fact, or `"new": true` when this is a different fact. With
  `"new": true` the note is written, and the result still lists the neighbors.
  A neighbor can be in another scope than the new note: a global note for a repo fact. The `hint`
  then says to update it only when the fact holds in that scope too, so for a global note in
  every repo. Else the writer passes `"new": true`.
- `newer`: with `--as-of`, the note was checked after that time. Nothing changed.

`kb add` exits with code 2 for `neighbors`, because nothing was written and a second call must
follow. The answer is on stdout as always. `created`, `updated`, `exists` and `newer` exit with 0,
and an error with 1.

The neighbor check finds a fact that a store holds in other words, which the title check and a
search miss. It also finds a note that says the opposite, so the writer corrects that note and
adds no second one. It compares a new note with the notes of its scope and the global notes. A
global note is also compared with the notes of every repo: a close repo note does not stop the
write, and the result names it. The measure is plain text, with no server and no model: BM25 over
the stems of the title and the body, as the share of one note that the other holds, in the larger
of the two directions. A rare word weighs most. A note at 0.32 or more is a neighbor. An update by
id skips the check. A note in the trash or in an instruction file is no neighbor. A note and a
note that it names in `"supersedes"` are never neighbors. `kb stale` uses the same measure and the
same line for its `duplicate` reason, so the audit and `kb add` agree on what a twin is.
`kb stale` pairs only notes of one scope, because a merge has one scope: `kb add` catches a twin
across scopes when the note is written. On the
seeded store, 10 of 10 notes written again by hand in other words find their original, and 0 of
10 new facts get a neighbor. Of the 134 seeded notes with no twin, 4 have a related note over the
line: the writer reads it and passes `"new": true`. In a store of a few notes, a related note is
named more often. A twin in words that share little with the stored note still gets through. The
log records each answer: `kb log --session` shows the notes that `kb add` named.

`--scope` takes `repo` (the repo of the current directory), `global` or a repo id. A scope that
has no notes is an error in `kb add`, `kb search` and `kb list`, so a typing error cannot put a
note where no session loads it. The first note of a repo is written from inside that repo, or with `--repo`.

kb syncs every note to git, so it refuses new text that holds a secret: `kb add`, an edit on the page,
and the text or rule of an audit Apply. It knows the shape of common tokens and keys (GitHub, AWS,
Anthropic, OpenAI, Slack, Stripe, Google, Twilio, Azure, Shopify, Mailgun, Telegram, DigitalOcean
and more), an authorization header or a Bearer or Basic value, a password in a URL, a password of
8 or more characters with a digit or a sign given to `password`, 4 to 12 digits next to `pin`,
`password`, `token` or a word such as `one-time code`, and a long random value given to a name such
as `API_KEY`. The error names the kind and the place, never the secret. Write a
placeholder instead. The scan knows common shapes only: a secret in another shape gets through, so
do not count on it as the only guard.

Skills: `/kb:clear`, `/kb:save`, `/kb:recover`, `/kb:audit`. Only you can start them, except
`/kb:save`, which the agent also starts by itself with the argument `auto`. `/kb:note` writes a rule the
user states to an instruction file, and the agent starts it on its own.

`kb log` prints one row per note: how often a session got it as a body, as a brief, as an index line
or not at all, how often an agent opened it (for a task, and as a check), how often a trigger loaded it, and its
verdicts. `--since <days>` takes the last days only. `--session <id>` prints the events of one
session in time order, and the notes that session got and has not judged yet. The rows count the
events of this machine. `last_activity` is the newest over all machines. A session that gives a
verdict twice judged the note once: its last verdict counts. A verdict with no session counts once
per note, verdict and day. A second line sums the ends of sessions: how many ended, how many of
them with a save, how many were worth a recovery, how many were recovered, and how many were
forgotten and why.

Every command accepts `--json`. The CLI knows nothing about Claude Code: only `hooks/` and `skills/` do.
There is one exception. A command names its session in the log with `--session <id>`, or else
`KB_SESSION`, or else `CLAUDE_CODE_SESSION_ID`, which Claude Code sets for each command an agent runs.

## Trust model

kb runs as you, on your machine, with your files. It has no server of its own. It uses the network
only to sync the store with its git remote. This is what it touches:

- **It reads** the store (`~/.kb`, or `KB_HOME`), the files of the repo that a note anchors,
  the instruction files (`CLAUDE.md`, `AGENTS.md` and the global file), and Claude Code's
  transcripts and auto memory under `~/.claude/projects/`. The hooks run at session start and
  end, before compaction, and around tool calls. They read the hook input and the store.
- **It writes** notes, the trash and `.state/` in the store. The weekly audit writes notes only, never a
  rule. The audit page's Apply writes rules
  into instruction files: the repo's `CLAUDE.md` or `AGENTS.md` (it creates `CLAUDE.md` when
  the repo has none), or the global file. `kb audit undo` takes those rules out again, and removes
  a file the Apply created when nothing else is in it. `/kb:note` and `/kb:save` edit instruction files too,
  with no question for a rule you typed in the session. A repo rule from auto memory waits for your
  yes. `/kb:save` removes auto
  memory files after a private copy (see Install). `kb-transcript` writes what an unsaved session
  said to a private file in `.state/recover/`. kb commits nothing to your repo.
- **It syncs** the store only, and only when the store has a git remote and `sync` is on: notes,
  the trash, `kb.config.json` and the roll-ups in `activity/`. `.state/` (the event log, the
  recover files, the memory copies, audit proposals) never leaves the machine.
- **It runs headless** in four places. `kb audit` and the page's Audit button start `claude -p`
  with a short list of kb commands, reads in the repo only and writes in its own temp folder only.
  The weekly audit starts the same agent at a session start (`auditEveryDays` 0 turns it off). A session start recovers past
  sessions in `claude -p --setting-sources ""`, which may run `kb search`, `kb show`, `kb add` and
  `kb help`, read only its own temp folder and the save skill, and write only in that folder
  (`recoverPerDay` 0 turns it off).
  `scripts/move-auto-memory.sh` starts `claude -p` for each memory folder, when you run it. Each is
  a Claude Code session, and it talks to Anthropic as any session does.
- **It serves** a page on `127.0.0.1` only, with a token per start. A request with another
  Host header is refused, unless the name is in `KB_SERVE_HOSTS` (a comma list, where a name that
  starts with a dot takes that domain and all names under it). Set it only for a reverse proxy you trust.
- **Its limits:** a write that looks like a secret is refused, and a transcript read is masked,
  but the scan knows common shapes only. A note is plain text in a git repo. Keep secrets out.

Report a security problem as `SECURITY.md` says.

## Install

Requirements: Claude Code 2.1.275 or later, [Bun](https://bun.sh) 1.3.14 or later (tested with 1.3 and 1.4) and git.
The hooks look for Bun in `KB_BUN`, on the PATH, then in `~/.bun/bin`, `~/.local/bin`, the mise and asdf shims and the Homebrew folders. Without Bun, kb is off, and a session start says so in one line.
There is no build step and no dependency to install: the page of `kb serve` comes built in `web/dist`.

kb installs from the `jrnxf` marketplace ([jrnxf/plugins](https://github.com/jrnxf/plugins)). In Claude Code:

```bash
/plugin marketplace add jrnxf/plugins
/plugin install kb@jrnxf
```

Or in a terminal:

```bash
claude plugin marketplace add jrnxf/plugins
claude plugin install kb@jrnxf
```

Your own marketplace can list it too, with a `github` source:

```json
{ "name": "kb", "source": { "source": "github", "repo": "jrnxf/kb" } }
```

Then two settings in `~/.claude/settings.json`:

```json
{
  "autoMemoryEnabled": false,
  "permissions": { "allow": ["Bash(kb help)", "Bash(kb show *)", "Bash(kb search *)", "Bash(kb add *)", "Bash(kb verify *)", "Bash(kb trash --auto *)"] }
}
```

- `autoMemoryEnabled` turns off Claude Code's auto memory. It is a second store with the same job,
  and its system prompt tells the agent to save preferences there. While it is on, `kb status`
  lists it, and every session start tells the agent to save nothing there. With it off, that rule is not sent. `/kb:save` empties it: rules go to
  instruction files, and facts go to kb. Before it removes a memory file, it keeps a copy that only you can
  read in `.state/memory-backup/<day>/` of the store, and the report says where. A copy goes with the trash:
  the next kb command clears the copies that are older than `trashDays` (30). `scripts/move-auto-memory.sh` also saves every memory folder to a tar file
  that only you can read.
- The allow rules let the agent read, save and check notes with no question. The session start and the
  hooks tell it to run these commands. `kb trash --auto` moves a note to the trash only, and
  `kb restore` takes it back. The skills allow their own commands. Without the rules, the
  default permission mode asks before each one.

With auto-update on for the marketplace, each machine follows the default branch. The plugin
sets no `version`, so every commit is a release.

The plugin puts `kb` on the PATH of Claude Code's shell only. For `kb serve` and the other commands
in your own terminal, add this function to `~/.bashrc` or `~/.zshrc`. It finds the installed plugin
and hands your arguments to `bin/kb-run.ts`. That file picks the install like Claude Code does: a
local install, then a project install that holds the current directory, then your user install.
The function only finds the file, so a plugin update can change the lookup and you keep the same function.

```bash
kb() {
  local p
  while IFS= read -r p; do
    [ -f "$p/bin/kb-run.ts" ] && { bun "$p/bin/kb-run.ts" "$@"; return; }
  done < <(grep -o '"installPath": *"[^"]*"' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json" 2>/dev/null | cut -d'"' -f4)
  echo "kb: no installed kb plugin has bin/kb-run.ts. Run: claude plugin install kb@jrnxf" >&2
  return 1
}
```

To work on the plugin, load a checkout for one session:

```bash
claude --plugin-dir /path/to/kb
```

Only you can read the store: kb makes `~/.kb` and its folders with mode 0700 and the files that it
writes with 0600. The first write after an update closes a store that an older kb left open: the
notes, the trash and `.state/` too, once. Git's own files in `.git/` keep the modes that git gives them.

A new store is a git repo with no remote. To back up and sync it, give it a private remote:

```bash
git -C ~/.kb remote add origin <your-private-repo-url> && kb sync
```

On a second machine, clone that repo before the first note: `git clone <your-private-repo-url> ~/.kb`.

## Develop

Development needs Bun 1.4.5, the `packageManager` version in each `package.json`. Bun 1.3 cannot read
the `web/` and `site/` lockfiles. kb itself still runs on Bun 1.3.14 or later, as it installs no package.

```bash
bun install --cwd web && bun run --cwd web playwright install chromium-headless-shell
bun run test && bun run test:mod && bun run typecheck && claude plugin validate .
```

`test/keys.test.ts` presses the page's keys in a headless Chromium, at desktop and phone width.
The `playwright install` step downloads that browser once.

The `ci` workflow in `.github/workflows/ci.yml` runs these checks on each pull request and each push to `main`.
It also rebuilds `web/` and fails when the committed `web/dist` differs.

Dependabot opens one pull request a week for every version update, after a 7-day cooldown (`.github/dependabot.yml`).
`bunfig.toml` in `web/` and `site/` makes Bun install no version published less than 7 days ago.
GitHub opens no security pull requests for Bun, so the `audit` workflow runs `bun audit` on both lockfiles each week.

The dev tools (TypeScript, Playwright, the Bun types) install from `web/bun.lock`, so every install is the same.
The root has no `bun.lock` on purpose. Claude Code installs a plugin's packages, dev tools too, when its root
holds a `package.json` and a lockfile. kb needs no package at run time. The root `package.json` holds scripts only,
and `test/package.test.ts` fails if a root lockfile or a root package appears.

To try a change on a store that looks like months of use (about 165 invented notes, 9 repos):

```bash
dir=$(mktemp -d) && bun scripts/seed.ts "$dir/seed"   # prints the KB_HOME to export
```

## License

[MIT](LICENSE)
