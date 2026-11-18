import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-engine-approvals-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function manifest(): GraphManifestSpec {
  return {
    id: "env-approvals",
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r-1",
    planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "file_write", allowOutsideRoot: false },
    nodes: [
      { id: "r-1", kind: "reason", declaredEffectClass: "file_write" },
      { id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: "amended.txt" } },
      { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [
      { from: "r-1", to: "v-1" },
      { from: "v-1", to: "s-1", when: "pass" },
    ],
  };
}

const proposeWrite = () => ({
  proposals: [{ tool: "write_file", args: { path: "amended.txt", content: "via-approval" } }],
  stopReason: "completed" as const,
});

describe("engine approvals.allow", () => {
  test("without the rule the run pauses awaiting-amendment", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "no-rule", manifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: scripted([proposeWrite()]),
      });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("awaiting-amendment");
      expect(readRun(db, "no-rule").some((e) => e.kind === "tool.approved")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("with the rule the file is written and tool.approved carries autoApprovedBy", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "allow-rule", manifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: scripted([proposeWrite()]),
        approvalsAllow: ["write_file"],
      });
      expect(out.status).toBe("succeeded");
      expect(readFileSync(join(root, "amended.txt"), "utf8")).toBe("via-approval");
      const approved = readRun(db, "allow-rule").filter((e) => e.kind === "tool.approved");
      expect(approved).toHaveLength(1);
      expect((JSON.parse(approved[0]!.payload) as { autoApprovedBy?: string }).autoApprovedBy).toBe("write_file");
    } finally {
      db.close();
    }
  });
});
