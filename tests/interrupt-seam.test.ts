import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import { InterruptedError } from "../src/graph/engine/log-retry.ts";
import { executeChain } from "../src/tools/run_cmd/exec.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { createRegistry } from "../src/tools/registry.ts";
import type { ToolDef } from "../src/tools/contracts.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-interrupt-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  return { root, stateDir };
}

function loop(): GraphManifestSpec {
  return {
    id: "interrupt-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };
const kinds = (db: ReturnType<typeof openLog>, runId: string, kind: string) => readRun(db, runId).filter((e) => e.kind === kind);
const payload = (e: { payload: string }) => JSON.parse(e.payload) as Record<string, unknown>;
const runStatus = (db: ReturnType<typeof openLog>, runId: string) =>
  (db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string }).status;

function hangingProvider(): Provider {
  return {
    id: "hang",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(): AsyncIterable<StreamEvent> {
      await new Promise<never>(() => {});
      yield { type: "finish", reason: "stop" };
    },
  };
}

const hangTool: ToolDef = {
  name: "hang_tool",
  description: "Hangs until its abort signal fires.",
  inputSchema: z.object({}),
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  validate: () => null,
  run: (_args, ctx) =>
    new Promise<never>((_resolve, reject) => {
      if (ctx.signal?.aborted) {
        reject(new InterruptedError("hang_tool interrupted"));
        return;
      }
      ctx.signal?.addEventListener("abort", () => reject(new InterruptedError("hang_tool interrupted")), { once: true });
    }),
};

describe("interrupt seam", () => {
  test("aborting the run signal during a model turn ends the run interrupted", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const ac = new AbortController();
    const pending = runGraph(db, "interrupt-model", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: hangingProvider(),
      profile,
      signal: ac.signal,
    });
    await Bun.sleep(50);
    ac.abort();
    const out = await pending;
    expect(out.status).toBe("interrupted");
    expect(kinds(db, "interrupt-model", "run.interrupted")).toHaveLength(1);
    expect(payload(kinds(db, "interrupt-model", "run.interrupted")[0]!)).toMatchObject({ reason: expect.stringContaining("interrupt") });
    expect(runStatus(db, "interrupt-model")).toBe("interrupted");
    expect(verifyProjections(db, "interrupt-model").ok).toBe(true);
    db.close();
  });

  test("aborting the run signal during a tool run ends the run interrupted", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([stubTurn({ text: "calling", calls: [{ name: "hang_tool", args: {} }] })]);
    const ac = new AbortController();
    const pending = runGraph(db, "interrupt-tool", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry: createRegistry([hangTool]),
      signal: ac.signal,
    });
    await Bun.sleep(50);
    ac.abort();
    const out = await pending;
    expect(out.status).toBe("interrupted");
    expect(kinds(db, "interrupt-tool", "run.interrupted")).toHaveLength(1);
    expect(runStatus(db, "interrupt-tool")).toBe("interrupted");
    expect(verifyProjections(db, "interrupt-tool").ok).toBe(true);
    db.close();
  });

  test("aborting during a long run_cmd tree-kills the child", async () => {
    const { root, stateDir } = scratch();
    void stateDir;
    const pidFile = join(root, "child.pid");
    const script = join(root, "sleep.mjs");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1 << 30);\n`,
    );
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    const ac = new AbortController();
    const pending = executeChain([{ file: process.execPath, args: [script] }], [], {
      cwd: root,
      env,
      timeoutMs: 60000,
      stallMs: 60000,
      signal: ac.signal,
    });
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
      await Bun.sleep(50);
    }
    expect(existsSync(pidFile)).toBe(true);
    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(InterruptedError);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  test("an already-aborted signal interrupts without running the model", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([stubTurn({ text: "never" })]);
    const ac = new AbortController();
    ac.abort();
    const out = await runGraph(db, "interrupt-early", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile,
      signal: ac.signal,
    });
    expect(out.status).toBe("interrupted");
    expect(provider.requests).toHaveLength(0);
    expect(runStatus(db, "interrupt-early")).toBe("interrupted");
    expect(verifyProjections(db, "interrupt-early").ok).toBe(true);
    db.close();
  });
});
