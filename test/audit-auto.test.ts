import { describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyAudit, auditBase, lastReceipt, noteRevs, openAudits, proposeAudit, readAll, readAudit, recordSeen, seenOther, writeAll } from "../cli/audit.ts";
import { AGENT_ENV, agentArgs, launch, waitRun } from "../cli/audit-run.ts";
import type { RepoInfo } from "../cli/scope.ts";
import type { Store } from "../cli/store.ts";
import { lives, sweepFolders } from "../cli/temp.ts";
import { due, runAutoAudit } from "../hooks/audit-auto.ts";
import { daysAgo, kb, logged, machineConfig, plain, putNote, sh, tempDir, tempRepo, tempStore } from "./helpers.ts";

const GLOBAL = { scope: null, root: null, head: null } as unknown as RepoInfo;
const FAKE = join(import.meta.dir, "fixtures", "fake-audit-agent.sh");
const RULES = "# Rules\n\n## Style\n";
const STALE = { stale: 6, hidden: 0 };

const ITEMS = [
  { id: "a", action: "rewrite", why: "The flag is now --repo.", body: "the new body of a" },
  { id: "b", action: "trash", why: "PR #12 is merged." },
  { id: "c", action: "promote", why: "The user stated it.", rule: "- Keep sentences short.", section: "Style" },
  { id: "d", action: "keep", checked: true, why: "I read cli/serve.ts." },
  { id: "e", action: "merge", merge: ["f"], why: "Both say the same.", body: "the merged body of e and f" },
];

function setup() {
  const store = tempStore();
  sh(store.home, "git", "init", "-q", "-b", "main");
  for (const id of ["a", "b", "c", "d", "e", "f"]) putNote(store, { id, kind: "convention", body: `body of ${id}` });
  const file = join(tempDir(), "CLAUDE.md");
  writeFileSync(file, RULES);
  machineConfig(store, { globalInstructions: file, sync: false });
  sh(store.home, "git", "add", "-A");
  sh(store.home, "git", "commit", "-q", "-m", "init");
  return { store, file };
}

const bytes = (store: Store, id: string) => readFileSync(store.find(id)!.path);

/** One weekly run of the global notes, with the fake agent in place of claude. */
async function weekly(store: Store, fake: string, extra: Record<string, string> = {}) {
  const env: Record<string, string> = { [AGENT_ENV]: FAKE, FAKE_AUDIT: fake, FAKE_OUT: tempDir(), FAKE_ITEMS: JSON.stringify({ items: ITEMS }), ...extra };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    return await runAutoAudit(store, { scope: "global", root: null, signal: STALE });
  } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
  }
}

describe("the weekly audit", () => {
  test("applies only the keeps and rewrites, leaves the trash, merge and promote for the user, says what it did, and one undo by id takes it all back", async () => {
    const { store, file } = setup();
    const before = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((id) => [id, bytes(store, id)]));
    const outcome = await weekly(store, "propose");
    expect(outcome).toMatchObject({ scope: "global", status: "applied", cost: 0.25 });
    const id = outcome.applyId!;

    // The rewrite stays in the index, with the mark of the run.
    expect(store.find("a")).toMatchObject({ body: "the new body of a", rewritten_by_audit: id });
    expect(store.find("a")!.unconfirmed).toBeUndefined();
    expect(kb(store, ["context"]).stdout).toMatch(/- a \[convention, rewritten by kb\]/);
    // A trash, a merge and a promote wait for the user as open cards, and their notes and the file are as they were.
    for (const each of ["b", "c", "e", "f"]) expect(bytes(store, each), each).toEqual(before[each]!);
    expect(readFileSync(file, "utf8")).toBe(RULES);
    expect(openAudits(store)).toEqual(["global"]);
    expect(readAudit(store, "global")!.items.map((item) => item.id)).toEqual(["b", "c", "e"]);
    expect(lastReceipt(readAudit(store, "global"))).toMatchObject({ id, auto: true });
    // One line of what it did, with the undo.
    expect(logged(store).filter((event) => event.ev === "did")).toEqual([
      { ev: "did", kind: "audit", op: id, what: "The weekly audit of global rewrote 1 note, checked 1 note.", command: `kb audit undo ${id}` },
    ]);
    const status = kb(store, ["status"]).stdout;
    expect(status).toContain("3 cards from the weekly audit wait for your yes: 1 trash, 1 merge, 1 rule.");
    // In a repo, the global cards still wait: a session there loads the global notes too.
    const inRepo = kb(store, ["status"], { cwd: tempRepo({ remote: "https://example.com/team/app.git" }) }).stdout;
    expect(inRepo).toContain("3 cards from the weekly audit of the global notes wait for your yes: 1 trash, 1 merge, 1 rule.");
    expect(sh(store.home, "git", "log", "-1", "--format=%B")).toContain(`kb-apply: ${id}`);

    // The id takes the run back from any directory, also from a repo of another scope.
    const undo = kb(store, ["audit", "undo", id], { cwd: tempRepo({ remote: "https://example.com/team/other.git" }) });
    expect(undo.code).toBe(0);
    for (const each of ["a", "d"]) expect(bytes(store, each)).toEqual(before[each]!);
    // The cards still wait.
    expect(readAudit(store, "global")!.items.map((item) => item.id)).toEqual(["b", "c", "e"]);
  });

  test("a helped verdict, kb verify and a keep in the page clear the mark, and a note that was unconfirmed stays so", async () => {
    const { store } = setup();
    putNote(store, { id: "u", kind: "convention", body: "body of u", unconfirmed: true, unconfirmed_by: "s1" });
    const items = [
      { id: "a", action: "rewrite", why: "x", body: "new a" },
      { id: "b", action: "rewrite", why: "x", body: "new b" },
      { id: "d", action: "rewrite", why: "x", body: "new d" },
      { id: "u", action: "rewrite", why: "x", body: "new u" },
    ];
    expect((await weekly(store, "propose", { FAKE_ITEMS: JSON.stringify({ items }) })).status).toBe("applied");
    expect(store.find("u")).toMatchObject({ unconfirmed: true, rewritten_by_audit: expect.any(String) });
    kb(store, ["verdict", "helped", "a"], { env: { KB_SESSION: "s2" } });
    kb(store, ["verify", "b"]);
    proposeAudit(store, { items: [{ id: "d", action: "keep", why: "x" }] }, GLOBAL);
    applyAudit(store, "global", { picks: [{ id: "d", action: "keep" }] });
    for (const id of ["a", "b", "d"]) expect(store.find(id)!.rewritten_by_audit, id).toBeUndefined();
  });

  test("a proposal that the user makes while the run reads the notes wins, and the run fails", async () => {
    const { store } = setup();
    const user = [{ id: "d", action: "keep", why: "the user's own audit" }];
    const outcome = await weekly(store, "race", { FAKE_USER_ITEMS: JSON.stringify({ items: user }) });
    expect(outcome.status).toBe("failed");
    expect(readAudit(store, "global")).toMatchObject({ items: [{ id: "d", why: "the user's own audit" }] });
    expect(readAudit(store, "global")!.auto).toBeUndefined();
    expect(store.find("a")!.body).toBe("body of a");
  });

  test("a run that proposes but then fails, or does not end with the line of a proposal, applies nothing", async () => {
    const { store } = setup();
    const before = bytes(store, "a");
    expect(await weekly(store, "propose", { FAKE_EXIT: "3" })).toMatchObject({ status: "failed" });
    expect(bytes(store, "a")).toEqual(before);
    expect(lastReceipt(readAudit(store, "global"))).toBeUndefined();
    writeFileSync(store.statePath("audit-auto.json"), JSON.stringify({ scopes: {} }));
    rmSync(store.statePath("audits.json"));
    expect(await weekly(store, "propose", { FAKE_ANSWER: "saved" })).toMatchObject({ status: "failed" });
    expect(bytes(store, "a")).toEqual(before);
  });

  test("another scope's run that starts in the same second, with the same safe name, cannot approve the weekly Apply", async () => {
    // a_b/c and a/b_c both become a_b_c in a file name.
    const store = tempStore();
    sh(store.home, "git", "init", "-q", "-b", "main");
    const weekly = "gitlab.example.com/a_b/c";
    const other = "gitlab.example.com/a/b_c";
    for (const id of ["a", "b", "c", "d"]) putNote(store, { id, scope: weekly, kind: "convention", body: `body of ${id}` });
    machineConfig(store, { sync: false });
    sh(store.home, "git", "add", "-A");
    sh(store.home, "git", "commit", "-q", "-m", "init");
    const before = bytes(store, "a");
    const gate = join(tempDir(), "gate");
    const env: Record<string, string> = { [AGENT_ENV]: FAKE, FAKE_AUDIT: "gate", FAKE_GATE: gate, FAKE_OUT: tempDir(), FAKE_ITEMS: JSON.stringify({ items: ITEMS.slice(0, 2) }) };
    const saved = Object.fromEntries([...Object.keys(env), "FAKE_ANSWER"].map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    setSystemTime(new Date("2026-11-30T12:00:00.100Z"));
    try {
      const run = runAutoAudit(store, { scope: weekly, root: tempRepo({ remote: `https://${weekly}.git` }), signal: STALE });
      Object.assign(process.env, { FAKE_AUDIT: "say", FAKE_ANSWER: "kb-audit: proposed", FAKE_OUT: tempDir() });
      launch(store, other, tempRepo({ remote: `https://${other}.git` }));
      const outcome = await run;
      await waitRun(store, other);
      expect(outcome.status).toBe("failed");
      expect(bytes(store, "a")).toEqual(before);
      expect(store.find("b")!.trashed).toBeFalsy();
    } finally {
      setSystemTime();
      for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
    }
  });

  test("a note that the agent read in another text than the run's snapshot stays as it is, also when its bytes came back", async () => {
    const { store } = setup();
    const before = bytes(store, "a");
    const outcome = await weekly(store, "peek", { FAKE_NOTE: store.find("a")!.path, FAKE_PEEK: "a", FAKE_EDIT: JSON.stringify({ id: "a", body: "a text the agent read" }) });
    expect(outcome.status).toBe("applied");
    expect(bytes(store, "a")).toEqual(before);
    expect(outcome.applyId).toBeTruthy();
  });

  test("a read records the revision of the text it parsed, also when the file changes before the record", () => {
    const { store } = setup();
    const before = noteRevs(store, "global").a!;
    const note = store.notes().find((n) => n.id === "a")!;
    writeFileSync(note.path, readFileSync(note.path, "utf8").replace("body of a", "a later text"));
    recordSeen(store, "t", [note]);
    expect(seenOther(store, "t", { a: before })).toEqual([]);
  });

  test("a note that the user edits while the run reads it keeps the edit", async () => {
    const { store } = setup();
    const outcome = await weekly(store, "edit", { FAKE_EDIT: JSON.stringify({ id: "a", body: "the user's edit of a" }) });
    expect(outcome.status).toBe("applied");
    expect(store.find("a")!.body).toBe("the user's edit of a");
    expect(outcome.applyId).toBeTruthy();
  });

  test("a proposal that the user saves after the run is found due keeps its place", async () => {
    const { store } = setup();
    let calls = 0;
    const clock = () => {
      if (++calls === 2) proposeAudit(store, { items: [{ id: "d", action: "keep", why: "the user's own audit" }] }, GLOBAL);
      return new Date();
    };
    const env: Record<string, string> = { [AGENT_ENV]: FAKE, FAKE_AUDIT: "propose", FAKE_OUT: tempDir(), FAKE_ITEMS: JSON.stringify({ items: ITEMS }) };
    const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      expect((await runAutoAudit(store, { scope: "global", root: null, signal: STALE, clock })).status).toBe("failed");
    } finally {
      for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(readAudit(store, "global")).toMatchObject({ items: [{ id: "d", why: "the user's own audit" }] });
    expect(store.find("a")!.body).toBe("body of a");
  });

  test("a proposal saved in the same second as the one that the run started from still changes the base of the run", () => {
    setSystemTime(new Date("2026-11-30T12:00:00.100Z"));
    try {
      const { store } = setup();
      proposeAudit(store, { items: [{ id: "d", action: "keep", why: "the first proposal" }] }, GLOBAL);
      const base = auditBase(readAudit(store, "global"));
      setSystemTime(new Date("2026-11-30T12:00:00.900Z"));
      proposeAudit(store, { items: [{ id: "d", action: "keep", why: "the user's own audit" }] }, GLOBAL);
      expect(auditBase(readAudit(store, "global"))).not.toBe(base);
    } finally {
      setSystemTime();
    }
  });

  test("the weekly agent writes no note: it may not run kb add, and kb refuses every write in its run", () => {
    const { store } = setup();
    const dir = tempDir();
    expect(agentArgs("p", "opus", dir, true)).not.toContain("Bash(kb add *)");
    expect(agentArgs("p", "opus", dir)).toContain("Bash(kb add *)");
    const before = bytes(store, "a");
    const run = { KB_AUDIT_RUN: "global", KB_AUDIT_TOKEN: "t", KB_AUDIT_BASE: "|" };
    for (const args of [["add"], ["trash", "a"], ["verify", "a"], ["audit", "undo"]]) {
      const out = kb(store, args, { env: run, stdin: JSON.stringify({ id: "a", body: "the agent's edit" }) });
      expect(out.code, args.join(" ")).not.toBe(0);
      expect(out.stderr, args.join(" ")).toContain("the weekly audit");
    }
    expect(bytes(store, "a")).toEqual(before);
    expect(store.find("a")!.trashed).toBeFalsy();
    expect(kb(store, ["show", "a"], { env: run }).code).toBe(0);
    // A read clears no trash: a note whose time in the trash is up stays for the next command of the user.
    putNote(store, { id: "old", trashed_at: daysAgo(400) }, true);
    expect(kb(store, ["list", "--json"], { env: run }).code).toBe(0);
    expect(store.find("old")?.trashed).toBe(true);
    kb(store, ["list", "--json"]);
    expect(store.find("old")).toBeUndefined();
  });

  // The time limit of the run must hold also when the shell of the agent dies and the agent goes on.
  test("a run whose shell alone dies leaves no agent behind", async () => {
    const { store } = setup();
    const out = tempDir();
    try {
      expect((await weekly(store, "orphan", { FAKE_OUT: out })).status).toBe("failed");
      const agent = Number(readFileSync(join(out, "pid"), "utf8"));
      for (let i = 0; i < 200 && lives(agent); i++) await Bun.sleep(25);
      expect(lives(agent)).toBe(false);
    } finally {
      if (existsSync(join(out, "pid"))) {
        const agent = Number(readFileSync(join(out, "pid"), "utf8"));
        if (lives(agent)) process.kill(agent, "SIGKILL");
        for (let i = 0; i < 200 && lives(agent); i++) await Bun.sleep(25);
      }
      sweepFolders(store);
    }
  });

  test("a run that ends with no proposal and no line of a run that found nothing failed", async () => {
    const { store } = setup();
    expect(await weekly(store, "silent")).toMatchObject({ status: "failed", error: "I could not write the proposal file." });
  });

  test("runs once a week per scope, at most 3 times a day, never while an Apply waits, and stops after 2 failures until the user audits", async () => {
    const { store } = setup();
    const now = new Date();
    const state = store.statePath("audit-auto.json");
    expect(due(store, "global", { stale: null, hidden: 0 }, now)).toBe(false);
    expect(due(store, "global", { stale: 0, hidden: 0 }, now)).toBe(false);
    expect(due(store, "global", { stale: null, hidden: 2 }, now)).toBe(true);
    machineConfig(store, { auditEveryDays: 0 });
    expect(due(store, "global", STALE, now)).toBe(false);
    machineConfig(store, { auditEveryDays: 7 });

    // A run of this week, a proposal of this week, or the cap of the day.
    writeFileSync(state, JSON.stringify({ scopes: { global: { started: daysAgo(6) } } }));
    expect(due(store, "global", STALE, now)).toBe(false);
    writeFileSync(state, JSON.stringify({ scopes: { global: { started: daysAgo(8) } } }));
    expect(due(store, "global", STALE, now)).toBe(true);
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    writeFileSync(state, JSON.stringify({ day, runs: 3, scopes: {} }));
    expect(due(store, "global", STALE, now)).toBe(false);
    writeFileSync(state, JSON.stringify({ scopes: {} }));
    proposeAudit(store, { items: [{ id: "d", action: "keep", why: "x" }] }, GLOBAL);
    expect(due(store, "global", STALE, now)).toBe(false);
    // A week later, the run replaces the proposal that waited with no picks.
    expect(due(store, "global", STALE, new Date(now.getTime() + 8 * 86_400_000))).toBe(true);

    // An Apply that stopped half way blocks the run until `kb audit undo`.
    const { store: other } = setup();
    expect((await weekly(other, "propose")).status).toBe("applied");
    const all = readAll(other);
    all.global!.receipts![0]!.pending = true;
    writeAll(other, all);
    writeFileSync(other.statePath("audit-auto.json"), JSON.stringify({ scopes: {} }));
    expect(due(other, "global", STALE, new Date(now.getTime() + 8 * 86_400_000))).toBe(false);

    // Two failures in a row: the scope waits for the user, and kb status says why.
    const { store: failing } = setup();
    expect((await weekly(failing, "fail")).status).toBe("failed");
    writeFileSync(failing.statePath("audit-auto.json"), JSON.stringify({ ...JSON.parse(readFileSync(failing.statePath("audit-auto.json"), "utf8")), scopes: { global: { started: daysAgo(8), failures: 1 } } }));
    expect((await weekly(failing, "fail")).status).toBe("failed");
    const later = new Date(now.getTime() + 8 * 86_400_000);
    expect(due(failing, "global", STALE, later)).toBe(false);
    expect(kb(failing, ["status"]).stdout).toContain("The weekly audit of global failed 2 times in a row");
    proposeAudit(failing, { items: [{ id: "d", action: "keep", why: "x" }] }, GLOBAL);
    expect(due(failing, "global", STALE, later)).toBe(true);
  });

  test("a broken receipt or run entry in the state files reads as empty, and the run stays due", () => {
    const { store } = setup();
    // Another writer or a half-done update can leave any shape in the state files.
    const audits = { global: { scope: "global", items: [], created: daysAgo(30), receipts: [null, 5, { id: "x" }, { id: "y", at: daysAgo(1), notes: "z" }], applied: "broken" } };
    writeFileSync(store.statePath("audits.json"), JSON.stringify(audits));
    for (const runs of ["null", "[1]", JSON.stringify({ global: null }), JSON.stringify({ global: { started: 5, log: null } })]) {
      writeFileSync(store.statePath("audit-runs.json"), runs);
      expect(due(store, "global", STALE)).toBe(true);
    }
    expect(readAudit(store, "global")?.receipts).toBeUndefined();
    expect(kb(store, ["status"]).code).toBe(0);
  });

  test("the legacy receipt of an older kb still undoes", () => {
    const { store } = setup();
    proposeAudit(store, { items: [ITEMS[0]!] }, GLOBAL);
    const before = bytes(store, "a");
    const id = applyAudit(store, "global", { picks: [{ id: "a", action: "rewrite" }] }).applyId;
    const path = store.statePath("audits.json");
    const raw = JSON.parse(readFileSync(path, "utf8"));
    raw.global.applied = raw.global.receipts[0];
    delete raw.global.receipts;
    writeFileSync(path, JSON.stringify(raw));
    expect(kb(store, ["audit", "undo"], { cwd: plain() }).code).toBe(0);
    expect(bytes(store, "a")).toEqual(before);
    expect(existsSync(path) && JSON.parse(readFileSync(path, "utf8")).global.applied).toBeFalsy();
    expect(lastReceipt(readAudit(store, "global"))).toMatchObject({ id });
  });
});
