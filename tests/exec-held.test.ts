import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DaemonClient } from "../src/client/types.ts";
import { validateRequest } from "../src/protocol/registry.ts";
import { EXIT_CODES, runExec } from "../src/runtime/exec/exec.ts";
import { settleHeld } from "../src/runtime/exec/held.ts";
import { heldSession, stamp } from "./daemon-held-fixture.ts";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

async function exec(turns: Parameters<typeof heldSession>[0], ...flags: string[]) {
  const s = await heldSession(turns);
  open.push(s);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runExec(["--project-root", s.root, "--state-dir", s.stateDir, "--mode", "smart", ...flags, "go"], { stdout: (d) => out.push(d), stderr: (d) => err.push(d) });
  return { s, code, out: out.join(""), err: err.join("") };
}
const clean = { name: "run_cmd", args: { command: "git clean -fd" } };
const curl = { name: "run_cmd", args: { command: "curl http://127.0.0.1:1/" } };

test("a held call does not stop exec: the answer is printed, the call is listed and the exit code asks for a person", async () => {
  const r = await exec([[clean], [curl], []]);
  expect(r.code).toBe(EXIT_CODES.NEEDS_APPROVAL);
  expect(r.out).toBe("finished\n");
  expect(r.err).toMatch(/done, except these 2 calls held for a person in session \S+:\n  h\d+ Run git clean -fd.*\n  h\d+ Run curl/);
  expect(r.err).not.toContain("needs approval:");
});

test("a run that held nothing says nothing about it", async () => {
  const r = await exec([[]]);
  expect(r.code).toBe(EXIT_CODES.SUCCESS);
  expect(r.err).not.toContain("held");
});

test("--approve deny answers no to all of them and exec succeeds", async () => {
  const r = await exec([[clean], [curl], []], "--approve", "deny");
  expect(r.code).toBe(EXIT_CODES.SUCCESS);
  expect(r.s.events("held.answered").map((e) => e["decision"])).toEqual(["no", "no"]);
  expect(r.s.events("held.started")).toEqual([]);
});

test("--approve tools cannot say yes for a person", async () => {
  const r = await exec([[clean], []], "--approve", "tools");
  expect(r.code).toBe(EXIT_CODES.NEEDS_APPROVAL);
  expect(r.s.events("held.answered")).toEqual([]);
  expect(r.s.events("approval.rejected")).toEqual([]);
});

test("another client can answer what exec left behind", async () => {
  const marker = "later.txt";
  const s = await heldSession([[stamp(marker)], []]);
  open.push(s);
  const err: string[] = [];
  await runExec(["--project-root", s.root, "--state-dir", s.stateDir, "--mode", "smart", "go"], { stdout: () => {}, stderr: (d) => err.push(d) });
  const sessionId = /in session (\S+):/.exec(err.join(""))![1]!;
  await s.ask("sessions.subscribe", { sessionId });
  const [h] = (await s.ask("held.list", { sessionId })).held;
  await s.ask("held.respond", { sessionId, answers: [{ heldId: h.heldId, argHash: h.argHash, decision: "yes" }] });
  await s.until((i) => i["type"] === "turn.ended" && i["turnId"] !== h.turnId);
  expect(existsSync(join(s.root, marker))).toBe(true);
});

function scriptedHeld(lists: { heldId: string; state: string; humanOnly?: boolean }[][], items: Record<string, unknown>[]) {
  const answers: unknown[] = [];
  const err: string[] = [];
  let answered = true;
  const wire = lists.map((l) => l.map((c) => ({ turnId: "t", itemId: "1", tool: "run_cmd", title: `title ${c.heldId}`, argHash: "x", reason: "", humanOnly: false, ...c })));
  const client = {
    async request(method: string, params: any) {
      expect(validateRequest(method, params).ok).toBe(true);
      if (method === "held.list") return { sessionId: "s", held: wire.shift() };
      answers.push(...params.answers.map((a: any) => `${a.heldId} ${a.decision}`));
      return { results: [] };
    },
  } as unknown as DaemonClient;
  const next = async () => {
    const item = items.shift();
    if (!item) throw new Error("waited for an event that never comes");
    return item;
  };
  const run = (approve: "none" | "deny" | "tools") => settleHeld({ client, sessionId: "s", approve, io: { stdout: () => {}, stderr: (d) => err.push(d) }, next, answerAsk: async () => answered });
  return { run, answers, err, refuseAsks: () => (answered = false) };
}

test("exec waits for every call it approved, and leaves the ones only a person may answer", async () => {
  const person = { heldId: "h3", state: "waiting", humanOnly: true };
  const f = scriptedHeld(
    [
      [{ heldId: "h1", state: "waiting" }, { heldId: "h2", state: "waiting" }, person],
      [{ heldId: "h1", state: "running" }, { heldId: "h2", state: "approved" }, person],
      [{ heldId: "h2", state: "running" }, person],
      [person],
    ],
    [{ type: "tool_call" }, { type: "turn.ended", status: "succeeded" }, { type: "turn.ended", status: "failed" }],
  );
  expect(await f.run("tools")).toBe(false);
  expect(f.answers).toEqual(["h1 yes", "h2 yes"]);
  expect(f.err.join("")).toBe("held call succeeded\nheld call failed\ndone, except this call held for a person in session s:\n  h3 title h3\n");
});

test("exec does not wait for an approved call that nothing is running", async () => {
  const f = scriptedHeld([[{ heldId: "h1", state: "waiting" }], [{ heldId: "h1", state: "approved" }]], []);
  expect(await f.run("tools")).toBe(false);
});

test("a question from a running call that exec cannot answer ends the wait", async () => {
  const f = scriptedHeld([[{ heldId: "h1", state: "waiting" }], [{ heldId: "h1", state: "running" }]], [{ type: "ask.opened" }]);
  f.refuseAsks();
  expect(await f.run("tools")).toBe(false);
});
