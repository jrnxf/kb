// A save that the agent starts by itself: `kb add --auto` and `kb trash --auto`. No person read
// these notes, so each write is listed with one command that takes it back, and the note stays out
// of the session-start index until a session confirms it.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildContext } from "../cli/context.ts";
import { beforeCommand } from "../cli/fire.ts";
import { removeIfEmpty } from "../cli/versions.ts";
import { workAfter } from "../hooks/transcript.ts";
import { kb, logged, putNote, sh, tempRepo, tempStore } from "./helpers.ts";

const add = (store: ReturnType<typeof tempStore>, note: object, flags: string[] = ["--auto"]) => kb(store, ["add", "--json", ...flags], { stdin: JSON.stringify(note) });
const dids = (store: ReturnType<typeof tempStore>) => logged(store).filter((event) => event.ev === "did") as { what: string; command: string }[];
/** The one write that kb listed. */
const onlyDid = (store: ReturnType<typeof tempStore>) => {
  const all = dids(store);
  expect(all).toHaveLength(1);
  return all[0]!;
};
const run = (store: ReturnType<typeof tempStore>, command: string) => kb(store, command.split(" ").slice(1));
const NOTE = { title: "Zorp needs the wipe flag before a reset", scope: "global", kind: "gotcha", body: "Run zorp with --wipe first, or the reset keeps the old cache.", triggers: ["cmd: zorp reset"] };

describe("the undo of a write that kb made by itself", () => {
  test("a new note is marked unconfirmed, and its undo moves it to the trash", () => {
    const store = tempStore();
    const result = add(store, NOTE);
    expect(result.code).toBe(0);
    const id = result.json.id as string;
    expect(readFileSync(result.json.path, "utf8")).toContain("\nunconfirmed: true\n");
    const did = onlyDid(store);
    expect(did.command).toBe(`kb trash ${id}`);
    expect(run(store, did.command).code).toBe(0);
    expect(store.find(id)!.trashed).toBe(true);
  });

  // PR #87 gave `kb trash` as the undo of an update: it threw the older text away with the change.
  test("an update gives back the old text of the note, and never moves the note to the trash", () => {
    const store = tempStore();
    putNote(store, { id: "zorp", title: "Zorp keeps its cache", body: "The old text that a person wrote." });
    const before = readFileSync(store.find("zorp")!.path, "utf8");
    expect(add(store, { id: "zorp", body: "A new text that the agent wrote." }).code).toBe(0);
    expect(store.find("zorp")!.unconfirmed).toBe(true);
    const did = onlyDid(store);
    expect(did.command).toStartWith("kb revert zorp ");
    expect(run(store, did.command).code).toBe(0);
    expect(readFileSync(store.find("zorp")!.path, "utf8")).toBe(before);
    // A second run of the same undo finds the old bytes, and changes nothing.
    const again = run(store, did.command);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Nothing to do");
    expect(readFileSync(store.find("zorp")!.path, "utf8")).toBe(before);
  });

  // Review of PR #89: kb read the bytes it had written after the commit, so a hand edit made
  // during the commit became the text that the revert expected, and the revert replaced it.
  test("a hand edit made while kb commits its update is never overwritten by the revert", () => {
    const store = tempStore();
    putNote(store, { id: "zorp", body: "The old text." });
    const path = store.find("zorp")!.path;
    sh(store.home, "git", "config", "core.hooksPath", ".git/hooks");
    const hook = join(store.home, ".git", "hooks", "pre-commit");
    writeFileSync(hook, `#!/bin/sh\nsed -i.bak 's/The text of the agent./A person fixed the text./' '${path}' && rm -f '${path}.bak'\n`);
    chmodSync(hook, 0o755);
    expect(add(store, { id: "zorp", body: "The text of the agent." }).code).toBe(0);
    rmSync(hook);
    const edited = readFileSync(path, "utf8");
    expect(edited).toContain("A person fixed the text.");
    const result = run(store, onlyDid(store).command);
    expect(result.code).not.toBe(0);
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  // Review of PR #89: the update was written before its undo, so a failed undo left a change that nothing could take back.
  test("when kb cannot save the undo of an update, it changes nothing", () => {
    const store = tempStore();
    putNote(store, { id: "zorp", body: "The old text." });
    const before = readFileSync(store.find("zorp")!.path, "utf8");
    writeFileSync(store.statePath("versions"), "not a folder");
    expect(add(store, { id: "zorp", body: "The text of the agent." }).code).not.toBe(0);
    expect(readFileSync(store.find("zorp")!.path, "utf8")).toBe(before);
    expect(dids(store)).toEqual([]);
  });

  // Review of PR #89: the compare decoded the bytes as UTF-8, so a byte that is not UTF-8 read as
  // the same U+FFFD that kb wrote, and the revert wrote over the edit.
  test("a revert compares bytes, so an edit that decodes to the same text is not overwritten", () => {
    const store = tempStore();
    putNote(store, { id: "zorp", body: "The old text." });
    expect(add(store, { id: "zorp", body: "A sign \uFFFD here." }).code).toBe(0);
    const path = store.find("zorp")!.path;
    const written = readFileSync(path);
    const at = written.indexOf(Buffer.from("\uFFFD"));
    const edited = Buffer.concat([written.subarray(0, at), Buffer.from([0xe9]), written.subarray(at + 3)]);
    writeFileSync(path, edited);
    expect(run(store, onlyDid(store).command).code).not.toBe(0);
    expect(readFileSync(path).equals(edited)).toBe(true);
  });

  // Review of PR #89: a prune saw the folder of a note empty, then removed it with all it held,
  // so a receipt saved in between was lost. Only an empty folder may go.
  test("the prune of the receipts never removes a folder that holds a receipt", () => {
    const store = tempStore();
    const dir = store.statePath(join("versions", "zorp"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0123456789abcdef.json"), "{}");
    removeIfEmpty(dir);
    expect(existsSync(join(dir, "0123456789abcdef.json"))).toBe(true);
    rmSync(join(dir, "0123456789abcdef.json"));
    removeIfEmpty(dir);
    removeIfEmpty(dir);
    expect(existsSync(dir)).toBe(false);
  });

  test("a revert is refused when the note changed after kb wrote it, so the newer text is not lost", () => {
    const store = tempStore();
    putNote(store, { id: "zorp", body: "The old text." });
    add(store, { id: "zorp", body: "The text of the agent." });
    const did = onlyDid(store);
    const path = store.find("zorp")!.path;
    const newer = readFileSync(path, "utf8").replace("The text of the agent.", "A person fixed the text.");
    writeFileSync(path, newer);
    const result = run(store, did.command);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("changed after kb wrote it");
    expect(readFileSync(path, "utf8")).toBe(newer);
  });

  test("finished open work moved to the trash by itself comes back with kb restore", () => {
    const store = tempStore();
    putNote(store, { id: "work", kind: "open-work", body: "Next: ship it." });
    expect(kb(store, ["trash", "work", "--auto"]).code).toBe(0);
    const did = onlyDid(store);
    expect(did.command).toBe("kb restore work");
    expect(run(store, did.command).code).toBe(0);
    expect(store.find("work")!.trashed).toBeFalsy();
  });

  test("a write without --auto lists nothing, and its JSON can neither set nor clear the mark", () => {
    const store = tempStore();
    const result = add(store, { ...NOTE, unconfirmed: true }, []);
    expect(store.find(result.json.id)!.unconfirmed).toBeUndefined();
    putNote(store, { id: "marked", unconfirmed: true });
    expect(add(store, { id: "marked", body: "A fix by hand.", unconfirmed: false }, []).code).toBe(0);
    expect(store.find("marked")!.unconfirmed).toBe(true);
    expect(dids(store)).toEqual([]);
  });
});

describe("an unconfirmed note", () => {
  test("stays out of the index and the briefs, and still loads at its trigger and in a search", () => {
    const store = tempStore();
    const repo = tempRepo();
    putNote(store, { id: "auto-gotcha", unconfirmed: true, triggers: ["cmd: zorp reset"] });
    putNote(store, { id: "auto-work", kind: "open-work", unconfirmed: true });
    putNote(store, { id: "read", body: "A note a person read." });
    const context = buildContext(store, repo);
    expect(context.index).toContain("read");
    expect(context.index).not.toContain("auto-gotcha");
    expect(context.text).not.toContain("auto-work");
    expect(context.text).toContain("2 notes that kb saved by itself load only at their trigger or file");
    const fired = beforeCommand(store, "zorp reset", repo, { session_id: "s1" });
    expect(fired?.text).toContain("[gotcha, unconfirmed]");
    expect(fired?.text).toContain("kb verdict helped");
    expect(kb(store, ["search", "Title of auto-gotcha"]).stdout).toContain("auto-gotcha");
  });

  test("still gets the pointer line when every note of the session is unconfirmed", () => {
    const store = tempStore();
    const repo = tempRepo();
    putNote(store, { id: "first-auto", unconfirmed: true });
    const context = buildContext(store, repo);
    expect(context.index).toEqual([]);
    expect(context.text).toContain("1 note that kb saved by itself loads only at its trigger or file");
    // HOLDBACK: a held-back start names it too, with no other note and next to one.
    writeFileSync(join(store.home, "kb.config.json"), JSON.stringify({ holdback: 1 }));
    const held = buildContext(store, repo, "s1");
    expect(held.holdback).toBe(true);
    expect(held.text).toContain("1 note that kb saved by itself loads only at its trigger or file");
    putNote(store, { id: "read" });
    expect(buildContext(store, repo, "s1")).toMatchObject({ holdback: true, bodies: ["read"] });
    expect(buildContext(store, repo, "s1").text).toContain("1 note that kb saved by itself loads only at its trigger or file");
  });

  test("a helped verdict and kb verify confirm it, and a wrong verdict does not", () => {
    const store = tempStore();
    for (const id of ["one", "two", "three"]) putNote(store, { id, unconfirmed: true });
    kb(store, ["verdict", "wrong", "three"]);
    kb(store, ["verdict", "helped", "one"]);
    kb(store, ["verify", "two"]);
    expect(store.find("one")!.unconfirmed).toBeUndefined();
    expect(store.find("two")!.unconfirmed).toBeUndefined();
    expect(store.find("three")!.unconfirmed).toBe(true);
    expect(buildContext(store, tempRepo()).index).toEqual(expect.arrayContaining(["one", "two"]));
  });

  // Review of PR #89: a save gave helped to a note it had opened, then updated by itself. That
  // confirmed its own write, and the undo of the write was refused.
  test("the session that wrote a note cannot confirm it, and another session can", () => {
    const store = tempStore();
    putNote(store, { id: "zorp", body: "The old text." });
    const writer = { env: { KB_SESSION: "writer" } };
    expect(kb(store, ["add", "--json", "--auto"], { stdin: JSON.stringify({ id: "zorp", body: "The text of the agent." }), ...writer }).code).toBe(0);
    kb(store, ["verdict", "helped", "zorp"], writer);
    kb(store, ["verify", "zorp"], writer);
    expect(store.find("zorp")!.unconfirmed).toBe(true);
    kb(store, ["verdict", "helped", "zorp"], { env: { KB_SESSION: "reader" } });
    expect(store.find("zorp")!.unconfirmed).toBeUndefined();
  });
});

// The check that stops a second save with nothing new must not hide real work, and must not count the save's own steps.
describe("the work after a save", () => {
  const SAVED = "2026-01-01T00:00:00Z";
  const after = (calls: { name: string; input: object }[]) => {
    const dir = tempRepo();
    const path = join(dir, "t.jsonl");
    const lines = [{ type: "user", timestamp: SAVED, message: { content: "save it" } }, ...calls.map((block, i) => ({ type: "assistant", timestamp: `2026-01-01T00:0${i + 1}:00Z`, message: { content: [{ type: "tool_use", ...block }] } }))];
    writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    return workAfter(path, SAVED, ["/tmp/scratch/draft.json"]);
  };
  const bash = (command: string) => ({ name: "Bash", input: { command } });
  test("an edit is work, even when a kb command names its file", () => {
    expect(after([{ name: "Edit", input: { file_path: "/home/user/app/src/billing.ts" } }, bash('kb search --check "/home/user/app/src/billing.ts"')])).toBe(true);
    expect(after([bash("kb search fixture && make test")])).toBe(true);
    expect(after([bash("kb add --file /home/user/app/note.json"), { name: "Write", input: { file_path: "/home/user/app/note.json" } }])).toBe(true);
  });
  test("a kb search with a quoted pipe and the drafts of the save are no work", () => {
    expect(after([bash('kb search --check "orders | refunds"')])).toBe(false);
    expect(after([{ name: "Write", input: { file_path: "/tmp/scratch/one.json" } }, bash("kb add --json --file /tmp/scratch/one.json"), { name: "Write", input: { file_path: "/tmp/scratch/draft.json" } }])).toBe(false);
  });
});
