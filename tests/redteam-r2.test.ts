import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint, type CheckpointManifest } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun } from "../src/core/event-log.ts";
import type { SqlDb } from "../src/core/sqlite.ts";
import { containsSecretValue, readManifest, sha256Hex } from "../src/core/state-dir.ts";
import { scan } from "../scripts/scan-clean.ts";
import { parseOpenCodeGoWireResponse } from "../src/runtime/opencode-go.ts";
import { runCli } from "../src/runtime/cli.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { scripted } from "./scripted-provider.ts";

const scratchDirs: string[] = [];
afterAll(() => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-rt2-${process.pid}-${name}-${Date.now()}`);
  scratchDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const rbManifest: GraphManifestSpec = {
  id: "rb",
  version: "1.0.0",
  entryNodeId: "c1",
  nodes: [
    { id: "c1", kind: "checkpoint", label: "base" },
    { id: "w1", kind: "act", tool: "write_file", args: { path: "a.txt", content: "AFTER" } },
    { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "a.txt" } },
    { id: "ask1", kind: "ask", question: "hold" },
    { id: "s1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [
    { from: "c1", to: "w1" },
    { from: "w1", to: "v1" },
    { from: "v1", to: "ask1", when: "pass" },
    { from: "ask1", to: "s1" },
  ],
};

async function pausedAfterWrite(name: string) {
  const { root, stateDir } = scratch(name);
  writeFileSync(join(root, "a.txt"), "BEFORE");
  const db = openLog(":memory:");
  const p = await runGraph(db, "rb", rbManifest, { mode: "build", projectRoot: root, stateDir });
  expect(p.status).toBe("paused");
  const ckptId = (db.query("SELECT id FROM checkpoints WHERE run_id = 'rb' AND label = 'base'").get() as { id: number }).id;
  return { root, stateDir, db, ckptId };
}

async function crashAtCompletion(db: SqlDb, ckptId: number, root: string, stateDir: string) {
  db.exec("CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'injected'); END;");
  await expect(rollbackToCheckpoint(db, "rb", ckptId, { projectRoot: root, stateDir })).rejects.toThrow("injected");
  db.exec("DROP TRIGGER rb_fail;");
}

describe("#21 a user checkpoint cannot pose as a PRE_RESTORE", () => {
  test("the PRE_RESTORE_ label prefix is reserved", async () => {
    const { root, stateDir, db, ckptId } = await pausedAfterWrite("reserved");
    expect(() => createCheckpoint(db, "rb", { label: `PRE_RESTORE_${ckptId}`, projectRoot: root, stateDir })).toThrow(/reserved/);
  });

  test("a PRE_RESTORE-labelled event without the internal marker does not skip drift checks", async () => {
    const { root, stateDir, db, ckptId } = await pausedAfterWrite("spoof");
    // A label planted directly in the log (as an older build allowed) must not count as an interrupted rollback.
    appendEvent(db, "rb", "checkpoint.created", { label: `PRE_RESTORE_${ckptId}`, manifestRef: "x", fileCount: 0 }, { actor: "kernel" });
    writeFileSync(join(root, "a.txt"), "BEFORE");
    const res = await rollbackToCheckpoint(db, "rb", ckptId, { projectRoot: root, stateDir });
    expect(res).toMatchObject({ ok: false, blocked: true });
  });
});

describe("#22 a retry whose plan grew snapshots the new paths", () => {
  test("the recorded PRE_RESTORE covers every restored path with its pre-rollback bytes", async () => {
    const { root, stateDir, db, ckptId } = await pausedAfterWrite("grew");
    await crashAtCompletion(db, ckptId, root, stateDir);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("BEFORE");

    const bAbs = join(root, "b.txt");
    const out = await writeFileTool.run({ path: "b.txt", content: "NEW" }, { projectRoot: root, abs: bAbs, stateDir });
    appendEvent(db, "rb", "tool.result", { tool: "write_file", ok: true, effectClass: "file_write", reversibility: "reversible", output: out }, { actor: "tool" });

    const res = await rollbackToCheckpoint(db, "rb", ckptId, { projectRoot: root, stateDir });
    expect(res).toMatchObject({ ok: true });
    const events = readRun(db, "rb");
    const done = events.find((e) => e.kind === "rollback.completed")!;
    const pre = db.query("SELECT event_id FROM checkpoints WHERE id = ?").get(JSON.parse(done.payload).preRestoreCheckpointId) as { event_id: number };
    const preEvent = events.find((e) => e.id === pre.event_id)!;
    const manifest = readManifest<CheckpointManifest>(stateDir, JSON.parse(preEvent.payload).manifestRef);
    const byName = Object.fromEntries(manifest.entries.map((e) => [e.abs.split(/[\\/]/).pop(), e.sha256]));
    expect(byName).toEqual({ "a.txt": sha256Hex(Buffer.from("AFTER")), "b.txt": sha256Hex(Buffer.from("NEW")) });
  });
});

describe("#20 both secret lists catch the same real token shapes", () => {
  const j = (...a: string[]) => a.join("");
  const shapes = [
    j("github", "_pat_", "A".repeat(22)),
    j("xo", "xo-", "1234567890-abc"),
    j("xo", "xe-", "1234567890-abc"),
    j("xo", "xc-", "1234567890-abc"),
    j("xo", "xd-", "1234567890-abc"),
    j("s", "k-ant-", "api03-abcdefgh"),
    j("s", "k-proj-", "abcd-efgh1234"),
    j("h", "f_", "abcdefgh1234"),
  ];
  const scanOne = (text: string) => scan(["a.ts"], () => text);
  for (const s of shapes) {
    test(`${s.slice(0, 8)}… is flagged by scan-clean and the runtime guard`, () => {
      expect(scanOne(`const k = "${s}";`)[0]).toContain("secret");
      expect(containsSecretValue(`const k = "${s}";`)).toBe(true);
    });
  }
  test("ids like ask-then-write stay clean in both", () => {
    expect(scanOne("ask-then-write ask-1234567890")).toEqual([]);
    expect(containsSecretValue("node ask-then-write")).toBe(false);
  });
});

describe("#23 #24 wire parser", () => {
  const P = "hello prompt";
  const PR = { inPer1M: 1, outPer1M: 1 };
  const wire = (message: unknown) => JSON.stringify({ choices: [{ message }] });

  test("#23 a null tool_calls entry is a malformed call, and valid siblings still run", () => {
    const r = parseOpenCodeGoWireResponse(
      wire({ role: "assistant", content: "", tool_calls: [null, { function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }),
      P,
      PR,
    );
    expect(r.rawError).toContain("malformed_tool_call");
    expect(r.proposals).toEqual([{ tool: "read_file", args: { path: "a.txt" } }]);
  });

  test("#24 an abstain keeps the tool-parse error", () => {
    const r = parseOpenCodeGoWireResponse(
      wire({ role: "assistant", content: "[ABSTAIN] no", tool_calls: [{ function: { name: "oops", arguments: "{bad json" } }] }),
      P,
      PR,
    );
    expect(r.stopReason).toBe("abstain");
    expect(r.rawError).toContain("malformed_tool_args for oops");
  });
});

describe("#25 audit and replay create and change nothing", () => {
  test("a missing database fails without creating it or the state dir", async () => {
    const { root } = scratch("audit-missing");
    const base = join(root, "..");
    const dbPath = join(base, "h.db");
    const stateDir = join(base, "fresh-state");
    for (const cmd of ["audit", "replay"]) {
      await expect(runCli([cmd, "nope", "--db", dbPath, "--state-dir", stateDir])).rejects.toThrow(/database not found/);
    }
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(stateDir)).toBe(false);
  });

  test("auditing a real run leaves the database bytes and a missing state dir untouched", async () => {
    const { root, stateDir } = scratch("audit-real");
    writeFileSync(join(root, "a.txt"), "x");
    const dbPath = join(root, "..", "h.db");
    const db = openLog(dbPath);
    await runGraph(db, "r", rbManifest, { mode: "build", projectRoot: root, stateDir });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const before = sha256Hex(readFileSync(dbPath));
    const otherState = join(root, "..", "other-state");
    const audit = await runCli(["audit", "r", "--db", dbPath, "--state-dir", stateDir]);
    expect(audit.output).toBeDefined();
    const replay = await runCli(["replay", "r", "--db", dbPath, "--state-dir", otherState]);
    expect(replay.exitCode).toBe(0);
    expect(sha256Hex(readFileSync(dbPath))).toBe(before);
    expect(existsSync(otherState)).toBe(false);
  });
});

describe("#27 a breaker accounts for the proposals it stops", () => {
  test("same turn: the proposals after the breaking call get tool.dropped", async () => {
    const { root } = scratch("drop-turn");
    writeFileSync(join(root, "a.txt"), "x");
    const db = openLog(":memory:");
    let turn = 0;
    const out = await runGraph(
      db,
      "d",
      buildReActGraph({
        id: "d",
        tier: "plan",
        maxIterations: 3,
        declaredEffectClass: "read",
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "build",
        projectRoot: root,
        approvePlan: true,
        maxConsecutiveFailures: 1,
        provider: scripted(() =>
          ++turn === 1
            ? {
                proposals: [
                  { tool: "read_file", args: { path: "../outside.txt" } },
                  { tool: "read_file", args: { path: "a.txt" } },
                  { tool: "read_file", args: { path: "a.txt" } },
                ],
                stopReason: "continue",
                tokensIn: 1,
                tokensOut: 1,
              }
            : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }),
      },
    );
    expect(out.pauseReason).toBe("repeated_failures");
    const events = readRun(db, "d");
    const dropped = events.filter((e) => e.kind === "tool.dropped").map((e) => JSON.parse(e.payload));
    expect(dropped).toEqual([
      { nodeId: expect.any(String), tool: "read_file", reason: "repeated_failures" },
      { nodeId: expect.any(String), tool: "read_file", reason: "repeated_failures" },
    ]);
    expect(events.filter((e) => e.kind === "tool.denied").length).toBe(1);
  });
});

describe("#26 an amendment records its own approval id", () => {
  test("plan.amendment_approved gets a generated id; the caller's id stays on the pending call's tool.approved", async () => {
    const { root, stateDir } = scratch("amend-id");
    const db = openLog(":memory:");
    let turn = 0;
    const manifest = buildReActGraph({
      id: "am",
      tier: "plan",
      maxIterations: 3,
      declaredEffectClass: "file_write",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
    });
    const modelHandler = () =>
      ++turn === 1
        ? { proposals: [{ tool: "write_file", args: { path: "w.txt", content: "w" } }], stopReason: "continue" as const, tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };
    const p = await runGraph(db, "am", manifest, { mode: "build", projectRoot: root, stateDir, approvePlan: true, provider: scripted(modelHandler) });
    expect(p.pauseReason).toBe("awaiting-amendment");
    await resumeGraph(db, "am", { mode: "build", projectRoot: root, stateDir, approveAmendment: true, humanApprovalId: "H1", provider: scripted(modelHandler) });
    const events = readRun(db, "am");
    const amend = JSON.parse(events.find((e) => e.kind === "plan.amendment_approved")!.payload);
    expect(amend.humanApprovalId).not.toBe("H1");
    expect(amend.humanApprovalId).toMatch(/^amend-/);
    const approved = events.filter((e) => e.kind === "tool.approved").map((e) => JSON.parse(e.payload).humanApprovalId);
    expect(approved).toEqual(["H1"]);
  });
});
