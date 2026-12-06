#!/bin/sh
# Stands in for `claude -p` in the tests. FAKE_AUDIT says what it does.
: > "$FAKE_OUT/started"
# It first runs a bare `kb audit`, as the skill does, to show that an agent never starts another agent.
kb audit > "$FAKE_OUT/status.txt" 2>&1
pwd -P > "$FAKE_OUT/cwd.txt"
printf '%s' "$KB_NO_SYNC" > "$FAKE_OUT/nosync.txt"
printf '%s' "$CLAUDE_CODE_SHELL" > "$FAKE_OUT/shell.txt"
# The arguments claude would get, one per NUL.
printf '%s\0' "$@" > "$FAKE_OUT/args.bin"
if git rev-parse 2>/dev/null; then echo repo; else echo none; fi > "$FAKE_OUT/git.txt"
# The run folder, the one place where the agent may write.
dir=""
prev=""
for arg in "$@"; do
  [ "$prev" = "--add-dir" ] && dir="$arg"
  prev="$arg"
done
printf '%s' "$dir" > "$FAKE_OUT/dir.txt"
# The answer of `--output-format json`: one line at the end.
answer() { printf '{"type":"result","subtype":"success","is_error":false,"result":"%s","total_cost_usd":0.25,"num_turns":4}\n' "$1"; }
case "$FAKE_AUDIT" in
  # FAKE_ANSWER and FAKE_EXIT change how a run that proposed ends.
  propose)
    printf '%s' "$FAKE_ITEMS" > "$dir/proposal.json"
    kb audit propose --file "$dir/proposal.json"
    answer "${FAKE_ANSWER-kb-audit: proposed}"
    exit "${FAKE_EXIT:-0}" ;;
  # The user edits a note with kb add while the weekly run reads it, and the run then proposes from the old text.
  edit)
    printf '%s' "$FAKE_EDIT" | env -u KB_AUDIT_TOKEN -u KB_AUDIT_BASE -u KB_AUDIT_RUN kb add
    printf '%s' "$FAKE_ITEMS" > "$dir/proposal.json"
    kb audit propose --file "$dir/proposal.json"
    answer "kb-audit: proposed" ;;
  # The agent reads FAKE_EDIT with kb show while the user has it in place, and the user then puts the old bytes back.
  peek)
    cp "$FAKE_NOTE" "$dir/before"
    printf '%s' "$FAKE_EDIT" | env -u KB_AUDIT_TOKEN -u KB_AUDIT_BASE -u KB_AUDIT_RUN kb add > /dev/null
    kb show "$FAKE_PEEK" > /dev/null
    cp "$dir/before" "$FAKE_NOTE"
    printf '%s' "$FAKE_ITEMS" > "$dir/proposal.json"
    kb audit propose --file "$dir/proposal.json"
    answer "kb-audit: proposed" ;;
  # The user proposes an audit of the scope while the weekly run reads the notes.
  race)
    printf '%s' "$FAKE_USER_ITEMS" > "$dir/user.json"
    env -u KB_AUDIT_TOKEN -u KB_AUDIT_BASE kb audit propose --file "$dir/user.json"
    printf '%s' "$FAKE_ITEMS" > "$dir/proposal.json"
    kb audit propose --file "$dir/proposal.json"
    answer "kb-audit: proposed" ;;
  # Proposes, ends badly, and waits for FAKE_GATE: another run starts in the same second meanwhile.
  gate)
    printf '%s' "$FAKE_ITEMS" > "$dir/proposal.json"
    kb audit propose --file "$dir/proposal.json"
    answer "saved"
    while [ ! -e "$FAKE_GATE" ]; do sleep 0.05; done ;;
  # Says FAKE_ANSWER and opens FAKE_GATE.
  say)
    answer "$FAKE_ANSWER"
    touch "$FAKE_GATE" ;;
  nothing) answer 'every note still holds\nkb-audit: nothing to propose' ;;
  # Ends with code 0 and no proposal, as a run that was denied its tools does.
  silent) answer 'I could not write the proposal file.' ;;
  slow) sleep 30 ;;
  # Kills the shell that started it, and goes on alone.
  orphan)
    echo "$$" > "$FAKE_OUT/pid"
    kill -9 "$PPID"
    exec sleep 30 ;;
  *) echo "boom"; exit 3 ;;
esac
