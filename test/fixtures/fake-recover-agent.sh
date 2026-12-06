#!/bin/sh
# Stands in for `claude -p` in the tests of the automatic recovery. FAKE_RECOVER says what it does.
# It reads the session and its end from the prompt, as the real run does, and writes with the real kb.
prompt="$2"
session=$(printf '%s\n' "$prompt" | sed -n 's/.*Its session id is `\([^`]*\)`.*/\1/p' | head -n 1)
ended=$(printf '%s\n' "$prompt" | sed -n 's/.*and ended `\([^`]*\)`.*/\1/p' | head -n 1)
answer() {
  printf '{"type":"result","subtype":"success","is_error":false,"result":"done","structured_output":{"report":"ok","rules":%s,"failed":""}}\n' "${FAKE_RULES:-[]}"
}
add() {
  printf '%s' "$1" > "$PWD/note.json"
  kb add --file "$PWD/note.json" --as-of "$ended" --recovered-from "$session" > /dev/null
}
case "$FAKE_RECOVER" in
  save)
    add "{\"title\":\"The build of $session needs a flag\",\"kind\":\"decision\",\"scope\":\"global\",\"new\":true,\"body\":\"Session $session found it.\"}"
    answer ;;
  judge)
    # The verdicts of the answer, as the test gives them. First the run reads one note, as a real run would.
    cp "$PWD/conversation.md" "$FAKE_COPY"
    kb show "$FAKE_ID" > /dev/null
    printf '{"type":"result","subtype":"success","is_error":false,"result":"done","structured_output":{"report":"ok","rules":[],"failed":"","helped":%s,"wrong":%s}}\n' "$FAKE_HELPED" "$FAKE_WRONG" ;;
  limit)
    # A note, then the user sets the daily limit to 0 while the run works.
    add "{\"title\":\"The build of $session needs a flag\",\"kind\":\"decision\",\"scope\":\"global\",\"new\":true,\"body\":\"Session $session found it.\"}"
    bun -e 'const f = `${process.env.KB_HOME}/local.json`; const j = await Bun.file(f).json().catch(() => ({})); await Bun.write(f, JSON.stringify({ ...j, recoverPerDay: 0 }));'
    answer ;;
  update)
    add "{\"title\":\"The build of $session needs a flag\",\"kind\":\"decision\",\"scope\":\"global\",\"new\":true,\"body\":\"Session $session found it.\"}"
    add "{\"id\":\"$FAKE_ID\",\"body\":\"The text of the recovery.\"}"
    answer ;;
  partial)
    # A note, then an answer with no failed field.
    add "{\"title\":\"The build of $session needs a flag\",\"kind\":\"decision\",\"scope\":\"global\",\"new\":true,\"body\":\"Session $session found it.\"}"
    printf '{"type":"result","subtype":"success","is_error":false,"result":"done","structured_output":{"report":"ok","rules":[]}}\n' ;;
  copy)
    # Keep a copy of what the run got to read.
    cp "$PWD/conversation.md" "$FAKE_COPY"
    answer ;;
  sleep)
    # A run that hangs: it says its process id, then becomes a sleep of FAKE_SLEEP seconds with that id.
    pwd -P >> "$FAKE_PIDS.cwd"
    echo "$$" >> "$FAKE_PIDS"
    exec sleep "${FAKE_SLEEP:-5}" ;;
  fork)
    # A run that hangs, with a process of its own that goes on in the background.
    sleep "${FAKE_SLEEP:-5}" > /dev/null 2>&1 &
    echo "$!" >> "$FAKE_PIDS.child"
    echo "$$" >> "$FAKE_PIDS"
    exec sleep "${FAKE_SLEEP:-5}" ;;
  beside)
    # A /kb:recover of the same session writes while this run works, then this run fails.
    printf '%s' "{\"title\":\"A note of a recovery by hand\",\"kind\":\"decision\",\"scope\":\"global\",\"new\":true,\"body\":\"Written beside the run.\"}" > "$PWD/hand.json"
    KB_RECOVER_RUN= KB_RECOVER_SESSION= KB_RECOVER_TOKEN= KB_RECOVER_ENDED= kb add --file "$PWD/hand.json" --recovered-from "$session" > /dev/null
    echo "API Error: the usage limit is reached" >&2; exit 1 ;;
  *) echo "API Error: the usage limit is reached" >&2; exit 1 ;;
esac
