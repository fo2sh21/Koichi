import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { verifyCompletionIntegrity } from "../src/graph/verifier.ts";

function result(db: ReturnType<typeof openLog>, payload: Record<string, unknown>) {
  appendEvent(db, "r1", "tool.result", { nodeId: "n1", ok: true, ...payload }, { actor: "tool" });
}

describe("policy-allowed effects and completion integrity", () => {
  test("a policy-allowed command counts as sanctioned outside auto", () => {
    const db = openLog(":memory:");
    startRun(db, "r1");
    result(db, { tool: "run_cmd", effectClass: "process_spawn", policyAllowed: true });
    expect(verifyCompletionIntegrity(db, "r1", undefined, { tier: "direct" })).toEqual({ ok: true });
  });

  test("a command without the marker or an approval stays unverified", () => {
    const db = openLog(":memory:");
    startRun(db, "r1");
    result(db, { tool: "run_cmd", effectClass: "process_spawn" });
    expect(verifyCompletionIntegrity(db, "r1", undefined, { tier: "direct" }).ok).toBe(false);
  });

  test("auto ignores the marker", () => {
    const db = openLog(":memory:");
    startRun(db, "r1");
    result(db, { tool: "run_cmd", effectClass: "process_spawn", policyAllowed: true });
    expect(verifyCompletionIntegrity(db, "r1", undefined, { tier: "auto" }).ok).toBe(false);
  });

  test("a policy-allowed file write still needs verification", () => {
    const db = openLog(":memory:");
    startRun(db, "r1");
    result(db, { tool: "write_file", effectClass: "file_write", policyAllowed: true, output: { path: "a.txt" } });
    expect(verifyCompletionIntegrity(db, "r1", undefined, { tier: "direct" }).ok).toBe(false);
  });
});
