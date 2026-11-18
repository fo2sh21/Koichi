import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-ask-user-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  return { root, stateDir };
}

function loop(
  tier: "direct" | "plan" | "auto" = "direct",
  planEnvelope?: GraphManifestSpec["planEnvelope"],
): GraphManifestSpec {
  return {
    id: "ask-loop",
    version: "1.0.0",
    tier,
    entryNodeId: "loop-1",
    ...(planEnvelope ? { planEnvelope } : {}),
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };
type Msg = { role: string; content?: unknown; tool_calls?: { id: string }[]; tool_call_id?: string };
const msgs = (r: CompiledRequest) => r.body.messages as Msg[];
const kinds = (db: ReturnType<typeof openLog>, runId: string, kind: string) => readRun(db, runId).filter((e) => e.kind === kind);
const payload = (e: { payload: string }) => JSON.parse(e.payload) as Record<string, unknown>;
const askCall = { name: "ask_user", args: { question: "Which option?", options: ["A", "B"], why: "need a decision" } };

describe("ask_user pauses the run", () => {
  for (const tier of ["direct", "plan", "auto"] as const) {
    test(`${tier} tier: an ask_user call pauses with awaiting-ask and never runs`, async () => {
      const { root, stateDir } = scratch();
      const db = openLog(":memory:");
      const provider = createStubProvider([stubTurn({ text: "asking", calls: [askCall] })]);
      const out = await runGraph(db, `ask-${tier}`, loop(tier), { mode: "build", projectRoot: root, stateDir, provider, profile });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("awaiting-ask");
      const paused = kinds(db, `ask-${tier}`, "run.paused").at(-1)!;
      expect(payload(paused)).toMatchObject({ reason: "awaiting-ask", nodeId: "loop-1", tool: "ask_user", question: "Which option?", options: ["A", "B"], why: "need a decision" });
      expect(kinds(db, `ask-${tier}`, "tool.denied")).toHaveLength(0);
      expect(kinds(db, `ask-${tier}`, "tool.result").filter((e) => String(payload(e).tool) === "ask_user")).toHaveLength(0);
      expect(kinds(db, `ask-${tier}`, "tool.proposed").filter((e) => String(payload(e).tool) === "ask_user")).toHaveLength(1);
      expect(verifyProjections(db, `ask-${tier}`).ok).toBe(true);
      db.close();
    });
  }

  test("a plan whose allowedTools omits ask_user still pauses, not denied", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([stubTurn({ text: "asking", calls: [askCall] })]);
    const out = await runGraph(db, "ask-omitted", loop("direct", { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false }), { mode: "build", projectRoot: root, stateDir, provider, profile });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("awaiting-ask");
    expect(kinds(db, "ask-omitted", "tool.denied")).toHaveLength(0);
    expect(verifyProjections(db, "ask-omitted").ok).toBe(true);
    db.close();
  });

  test("resume without answer throws; resume with answer continues after the tool results", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => (turn === 0 ? stubTurn({ text: "asking", calls: [askCall] }) : stubTurn({ text: "done" })));
    const first = await runGraph(db, "ask-resume", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile });
    expect(first.status).toBe("paused");
    await expect(resumeGraph(db, "ask-resume", { mode: "build", projectRoot: root, stateDir, provider, profile })).rejects.toThrow(
      "run ask-resume is paused on ask_user: pass answer to resume",
    );
    await expect(
      resumeGraph(db, "ask-resume", { mode: "build", projectRoot: root, stateDir, provider, profile, humanApprovalId: "h-1" }),
    ).rejects.toThrow("run ask-resume is paused on ask_user: pass answer to resume");
    const resumed = await resumeGraph(db, "ask-resume", { mode: "build", projectRoot: root, stateDir, provider, profile, answer: "use option B" });
    expect(resumed.status).toBe("succeeded");
    const resolved = kinds(db, "ask-resume", "ask.resolved");
    expect(resolved).toHaveLength(1);
    expect(payload(resolved[0]!)).toMatchObject({ answer: "use option B" });
    const next = provider.requests[1]!;
    const m = msgs(next);
    const ai = m.findIndex((x) => x.role === "assistant" && (x.tool_calls?.length ?? 0) > 0);
    expect(ai).toBeGreaterThanOrEqual(0);
    expect(m[ai]!.tool_calls).toHaveLength(1);
    expect(m[ai + 1]!.role).toBe("tool");
    expect(m[ai + 2]!.role).toBe("user");
    expect(String(m[ai + 2]!.content ?? "")).toContain("use option B");
    expect(verifyProjections(db, "ask-resume").ok).toBe(true);
    db.close();
  });

  test("calls before ask_user run, calls after do not, and all results stay contiguous", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const turn0 = stubTurn({
      text: "reading then asking",
      calls: [
        { name: "read_file", args: { path: "f.txt" } },
        askCall,
        { name: "read_file", args: { path: "f.txt" } },
      ],
    });
    const provider = createStubProvider((req, turn) => (turn === 0 ? turn0 : stubTurn({ text: "done" })));
    const first = await runGraph(db, "ask-sandwich", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("awaiting-ask");
    expect(kinds(db, "ask-sandwich", "tool.proposed").filter((e) => String(payload(e).tool) === "read_file")).toHaveLength(1);
    const resumed = await resumeGraph(db, "ask-sandwich", { mode: "build", projectRoot: root, stateDir, provider, profile, answer: "use option B" });
    expect(resumed.status).toBe("succeeded");
    const m = msgs(provider.requests[1]!);
    const ai = m.findIndex((x) => x.role === "assistant" && (x.tool_calls?.length ?? 0) > 0);
    expect(m[ai]!.tool_calls).toHaveLength(3);
    expect([m[ai + 1]!.role, m[ai + 2]!.role, m[ai + 3]!.role]).toEqual(["tool", "tool", "tool"]);
    expect(String(m[ai + 3]!.content ?? "")).toContain("not run: the turn paused to ask the user");
    expect(m[ai + 4]!.role).toBe("user");
    expect(String(m[ai + 4]!.content ?? "")).toContain("use option B");
    expect(verifyProjections(db, "ask-sandwich").ok).toBe(true);
    db.close();
  });

  test("invalid args give an error tool result and no pause", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => (turn === 0 ? stubTurn({ text: "bad ask", calls: [{ name: "ask_user", args: {} }] }) : stubTurn({ text: "done" })));
    const out = await runGraph(db, "ask-invalid", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile });
    expect(out.status).toBe("succeeded");
    expect(kinds(db, "ask-invalid", "run.paused")).toHaveLength(0);
    const denied = kinds(db, "ask-invalid", "tool.denied");
    expect(denied.length).toBeGreaterThan(0);
    expect(String(payload(denied[0]!).reason ?? "")).toContain("invalid argument");
    expect(verifyProjections(db, "ask-invalid").ok).toBe(true);
    db.close();
  });
});
