import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { projectEvent } from "../src/daemon/project.ts";
import { readRun } from "../src/core/event-log.ts";
import { reviewLine } from "../packages/tui/src/review.ts";
import { reviewerRun } from "./reviewer-run-fixture.ts";

let open: ReturnType<typeof reviewerRun> | undefined;
const start = () => (open = reviewerRun());
afterEach(() => {
  open?.close();
  open = undefined;
});

const files = (f: ReturnType<typeof reviewerRun>, n: number) =>
  Array.from({ length: n }, (_, i) => {
    const path = join(f.outside, `f${i}.txt`);
    writeFileSync(path, "x");
    return { name: "read_file", args: { path } };
  });
const cleans = ["git clean -fd", "git clean -fdq"].map((command) => [{ name: "run_cmd", args: { command } }]);
const refuse = (reason = "read the copy in the project instead") => ({ verdict: "refuse", reason });
const allow = { verdict: "allow", reason: "fine" };

describe("a reviewer refusal", () => {
  test("goes back to the agent with the reason and the run carries on", async () => {
    const f = start();
    const out = await f.run("r", [[{ name: "read_file", args: { path: f.note } }]], [refuse()]);
    expect(out.status).toBe("succeeded");
    expect(f.agentBodies[1]).toContain("read the copy in the project instead");
    expect(f.agentBodies[1]).not.toContain("outside-bytes");
    expect(f.payloads("r", "tool.denied")).toMatchObject([{ refusedBy: "reviewer" }]);
    expect(f.payloads("r", "approval.reviewed")).toMatchObject([{ verdict: "refuse" }]);
  });

  test("shows on the wire and in the terminal", async () => {
    const f = start();
    await f.run("r", [[{ name: "read_file", args: { path: f.note } }]], [refuse()]);
    const item = readRun(f.db, "r").filter((e) => e.kind === "approval.reviewed").map((e) => projectEvent(e))[0];
    expect(item).toMatchObject({ type: "tool.reviewed", verdict: "refuse" });
    expect(reviewLine({ verdict: "refuse", reason: "no" })).toBe("reviewer refused: no");
  });

  test("the same call again is held for a person without a second model call", async () => {
    const f = start();
    const call = { name: "read_file", args: { path: f.note } };
    const out = await f.run("r", [[call], [call]], [refuse()]);
    expect(out.status).toBe("paused");
    expect(f.reviews).toHaveLength(1);
    expect(f.payloads("r", "approval.reviewed").map((p) => p.verdict)).toEqual(["refuse", "ask"]);
  });

  test("a changed call at the same target gets one more look, and may be allowed", async () => {
    const f = start();
    await f.run("r", cleans, [refuse(), { ...allow, asked: true }]);
    expect(f.reviews).toHaveLength(2);
    expect(f.payloads("r", "approval.reviewed").map((p) => p.verdict)).toEqual(["refuse", "allow"]);
    expect(f.payloads("r", "tool.denied")).toHaveLength(1);
  });

  test("a changed call at the same target that is refused again is held", async () => {
    const f = start();
    const out = await f.run("r", cleans, [refuse()]);
    expect(out.status).toBe("paused");
    expect(f.payloads("r", "approval.reviewed").at(-1)).toMatchObject({ verdict: "ask", reason: expect.stringContaining("refused twice") });
  });

  test("refusals of different targets do not trip the failure breaker", async () => {
    const f = start();
    const turns = files(f, 7).map((c) => [c]);
    const out = await f.run("r", turns, [refuse()]);
    expect(out.status).toBe("succeeded");
    expect(f.payloads("r", "approval.reviewed").every((p) => p.verdict === "refuse")).toBe(true);
  });

  test("the eleventh refusal is held even at a new target", async () => {
    const f = start();
    const calls = files(f, 11);
    const out = await f.run("r", [calls.slice(0, 6), calls.slice(6)], [refuse()]);
    expect(out.status).toBe("paused");
    expect(f.payloads("r", "approval.reviewed").map((p) => p.verdict)).toEqual([...Array(10).fill("refuse"), "ask"]);
  });

  test("a new message from the person clears the memory of refusals", async () => {
    const f = start();
    const call = { name: "read_file", args: { path: f.note } };
    await f.run("a", [[call]], [refuse()], { prompt: "look around" });
    const out = await f.run("b", [[call]], [refuse()], { prompt: "try it again" });
    expect(out.status).toBe("succeeded");
    expect(f.reviews).toHaveLength(2);
    expect(f.payloads("b", "approval.reviewed")).toMatchObject([{ verdict: "refuse" }]);
  });

  test("a graph step with no agent to read the reason is held, not skipped", async () => {
    const f = start();
    const graph = buildDirectGraph({ id: "r", version: "1.0.0", tool: "read_file", args: { path: f.note } });
    const out = await f.run("r", [], [refuse()], { graph });
    expect(out.status).toBe("paused");
    expect(f.payloads("r", "approval.reviewed")).toMatchObject([{ verdict: "ask" }]);
  });
});
