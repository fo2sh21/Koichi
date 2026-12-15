import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { collectIrreversibleFlags, formatFlags } from "../src/core/irreversible-flags.ts";
import { isGitPush, isPackageInstall } from "../src/core/irreversible-commands.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Db = ReturnType<typeof openLog>;

function result(db: Db, runId: string, payload: Record<string, unknown>, args?: Record<string, unknown>): number {
  let proposalId: number | undefined;
  if (args) proposalId = appendEvent(db, runId, "tool.proposed", { tool: payload.tool, args }, { actor: "model" }).id;
  return appendEvent(db, runId, "tool.result", { ok: true, ...payload, ...(proposalId ? { proposalId } : {}) }, { actor: "tool" }).seq;
}

describe("irreversibility flags", () => {
  test("command matchers", () => {
    for (const c of ["npm install", "npm i left-pad", "pnpm add x", "yarn", "bun add zod", "pip install x", "uv pip install x", "python -m pip install x", "cargo add serde", "go get x", "sudo apt-get install -y curl", "winget install x", "cd a && npm ci"]) {
      expect(isPackageInstall(c)).toBe(true);
    }
    for (const c of ["npx foo", "bunx foo", "npm run build", "npm test", "echo npm install", "pip list", "bun test"]) {
      expect(isPackageInstall(c)).toBe(false);
    }
    expect(isGitPush("git push origin main")).toBe(true);
    expect(isGitPush("echo hi && git push")).toBe(true);
    expect(isGitPush("git -C repo push")).toBe(true);
    expect(isGitPush('echo "git push"')).toBe(false);
    expect(isGitPush("git status")).toBe(false);
  });

  test("each kind comes from a logged tool result and rolled-back events give none", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      result(db, "r1", { tool: "fetch_url", effectClass: "network_call" });
      result(db, "r1", { tool: "mcp_call", effectClass: "external_service" });
      result(db, "r1", { tool: "x", effectClass: "opaque" });
      result(db, "r1", { tool: "write_file", effectClass: "persistent_effect", reversibility: "irreversible" });
      result(db, "r1", { tool: "run_cmd", effectClass: "process_spawn", output: {} }, { command: "npm install left-pad" });
      result(db, "r1", { tool: "run_cmd", effectClass: "process_spawn", output: {} }, { command: "git push" });
      result(db, "r1", { tool: "run_cmd", effectClass: "process_spawn", output: { handle: "h1" } }, { command: "bun dev", background: "run" });
      result(db, "r1", { tool: "run_cmd", effectClass: "process_spawn", output: { handle: "h2" } }, { command: "bun srv", background: "detached" });
      result(db, "r1", { tool: "run_cmd", effectClass: "process_spawn", output: {} }, { stopHandle: "h2" });
      appendEvent(db, "r1", "tool.result", { ok: false, tool: "fetch_url", effectClass: "network_call" }, { actor: "tool" });
      const kinds: string[] = collectIrreversibleFlags(db, "r1", -1).map((f) => f.kind);
      expect(kinds.sort()).toEqual(
        ["network_call", "external_service", "opaque", "persistent_effect", "irreversible", "package_install", "git_push", "process_running"].sort(),
      );
      const install = collectIrreversibleFlags(db, "r1", -1).find((f) => f.kind === "package_install")!;
      expect(install.detail).toBe("npm install left-pad");
      expect(formatFlags(collectIrreversibleFlags(db, "r1", -1))).toContain("network_call ×1 (fetch_url)");

      startRun(db, "r2");
      const ck = appendEvent(db, "r2", "checkpoint.created", { label: "c" }, { actor: "kernel" }).seq;
      const s = result(db, "r2", { tool: "fetch_url", effectClass: "network_call" });
      appendEvent(db, "r2", "rollback.completed", { checkpointId: 1, rolledBackAfterSeq: ck }, { actor: "kernel" });
      expect(s).toBeGreaterThan(ck);
      expect(collectIrreversibleFlags(db, "r2", -1)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a checkpoint row holds the flags since the previous checkpoint only", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-flags-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    writeFileSync(join(root, "a.txt"), "a");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      result(db, "r1", { tool: "fetch_url", effectClass: "network_call" });
      const c1 = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c1", projectRoot: root, stateDir });
      result(db, "r1", { tool: "mcp_call", effectClass: "external_service" });
      const c2 = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c2", projectRoot: root, stateDir, paths: [join(root, "a.txt")] });
      const c3 = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c3", projectRoot: root, stateDir });
      const col = (id: number) =>
        (db.query("SELECT irreversible FROM checkpoints WHERE id = ?").get(id) as { irreversible: string | null }).irreversible;
      expect((JSON.parse(col(c1.checkpointId)!) as { kind: string }[]).map((f) => f.kind)).toEqual(["network_call"]);
      expect((JSON.parse(col(c2.checkpointId)!) as { kind: string }[]).map((f) => f.kind)).toEqual(["external_service"]);
      expect(col(c3.checkpointId)).toBeNull();
    } finally {
      db.close();
    }
  });
});
