import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, readRun, scrubSecrets, setRunStatus, startRun } from "../src/core/event-log.ts";
import { argHash } from "../src/gateway/grants.ts";
import type { HoldAsk } from "../src/graph/engine/dispatch-hold.ts";
import { reviewerRun } from "./reviewer-run-fixture.ts";

let fx: ReturnType<typeof reviewerRun>;
beforeEach(() => {
  fx = reviewerRun();
});
afterEach(() => fx.close());

const hold = { verdict: "hold", reason: "needs a person" };
const wipe = () => ({ name: "delete_path", args: { path: fx.note } });
const shownHash = () => argHash("delete_path", scrubSecrets({ path: fx.note }));
const all = { holdAsks: () => true };

test("a held call does not run, and the rest of the work does", async () => {
  writeFileSync(join(fx.root, "a.txt"), "still-read");
  const out = await fx.run("r1", [[wipe()], [{ name: "read_file", args: { path: "a.txt" } }]], [hold], all);
  expect(out.status).toBe("succeeded");
  expect(existsSync(fx.note)).toBe(true);
  expect(fx.agentBodies[2]).toContain("still-read");
  const [held] = fx.payloads("r1", "action.held");
  expect(held).toMatchObject({ tool: "delete_path", argHash: shownHash() });
  expect(held!.stateDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(fx.agentBodies[1]).toContain("needs the person's yes");
  expect(fx.payloads("r1", "run.paused")).toEqual([]);
});

test("without the option the run pauses as before", async () => {
  const out = await fx.run("r1", [[wipe()]], [hold]);
  expect(out.status).toBe("paused");
  expect(fx.payloads("r1", "action.held")).toEqual([]);
});

test("the session can keep an ask as a pause", async () => {
  const seen: HoldAsk[] = [];
  const out = await fx.run("r1", [[wipe()]], [hold], { holdAsks: (ask) => (seen.push(ask), false) });
  expect(out.status).toBe("paused");
  expect(seen).toEqual([{ tool: "delete_path", argHash: shownHash() }]);
});

test("held calls do not count as failures", async () => {
  const targets = ["a", "b", "c", "d", "e", "f"].map((n) => join(fx.outside, n));
  for (const t of targets) writeFileSync(t, "x");
  const out = await fx.run("r1", targets.map((path) => [{ name: "delete_path", args: { path } }]), [hold], all);
  expect(out.status).toBe("succeeded");
  expect(fx.payloads("r1", "action.held")).toHaveLength(6);
});

test("the state fingerprint follows the target's content, even at the same size", async () => {
  await fx.run("r1", [[wipe()]], [hold], all);
  await fx.run("r2", [[wipe()]], [hold], all);
  writeFileSync(fx.note, "outside-BYTES");
  await fx.run("r3", [[wipe()]], [hold], all);
  const digest = (run: string) => fx.payloads(run, "action.held")[0]!.stateDigest;
  expect(digest("r2")).toBe(digest("r1"));
  expect(digest("r3")).not.toBe(digest("r1"));
});

test("a call the log cannot store exactly still pauses", async () => {
  const key = ["sk", "ant", "api03", "A".repeat(60)].join("-");
  const out = await fx.run("r1", [[{ name: "run_cmd", args: { command: `npx mytool ${key}` } }]], [hold], all);
  expect(out.status).toBe("paused");
  expect(fx.payloads("r1", "action.held")).toEqual([]);
});

test("a large write is held with its content kept aside", async () => {
  const content = "line\n".repeat(20_000);
  const out = await fx.run("r1", [[{ name: "write_file", args: { path: join(fx.outside, "big.txt"), content } }]], [hold], all);
  expect(out.status).toBe("succeeded");
  const [held] = fx.payloads("r1", "action.held");
  expect(existsSync(join(fx.base, "state", "staging", `${held!.proposalId}.json`))).toBe(true);
  expect(existsSync(join(fx.outside, "big.txt"))).toBe(false);
});

test("asking again after the person's no is refused, and after a yes it points at the first one", async () => {
  startRun(fx.db, "sess");
  setRunStatus(fx.db, "sess", "paused", "kernel");
  const answer = (decision: "yes" | "no", run = "r1") => (): boolean => {
    const held = readRun(fx.db, run).find((e) => e.kind === "action.held");
    if (held && fx.payloads("sess", "held.answered").every((p) => p.heldId !== held.id)) {
      appendEvent(fx.db, "sess", "held.answered", { heldId: held.id, decision }, { actor: "user" });
    }
    return true;
  };
  await fx.run("r1", [[wipe()], [wipe()]], [hold], { holdAsks: answer("no") });
  expect(fx.payloads("r1", "action.held")).toHaveLength(1);
  expect(fx.payloads("r1", "tool.denied")).toMatchObject([{ refusedBy: "person" }]);
  expect(fx.agentBodies[2]).toContain("already said no");
  await fx.run("r2", [[wipe()], [wipe()]], [hold], { holdAsks: answer("yes", "r2") });
  const [first, again] = readRun(fx.db, "r2").filter((e) => e.kind === "action.held");
  expect(JSON.parse(again!.payload).repeatOf).toBe(first!.id);
});
