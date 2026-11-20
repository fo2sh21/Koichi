import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { runCli } from "../src/runtime/cli.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("cli resume forwards --notify-only on non-budget pauses", () => {
  test("resuming an ask_user pause with --notify-only does not pause on budget_threshold", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt1-notify-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const dbPath = join(stateDir, "harness.db");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "a.txt"), "ok");

    const manifest: GraphManifestSpec = {
      id: "notify-ask-loop",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };

    const db = openLog(dbPath);
    const p1 = createStubProvider([stubTurn({ calls: [{ name: "ask_user", args: { question: "continue?" } }] })]);
    const paused = await runGraph(db, "r-notify", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      maxSteps: 1,
      notifyOnly: true,
      provider: p1,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-ask");
    db.close();

    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    const cfgPath = join(base, "cfg.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        provider: "mocklocal",
        providers: { mocklocal: { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "m" } },
      }),
    );
    const savedCfg = process.env[USER_CONFIG_ENV];
    process.env[USER_CONFIG_ENV] = cfgPath;

    try {
      const res = await runCli([
        "resume",
        "r-notify",
        "--state-dir",
        stateDir,
        "--project-root",
        root,
        "--db",
        dbPath,
        "--notify-only",
        "--answer",
        "yes",
      ]);
      const out = res.output as { status: string; pauseReason?: string };
      expect(out.status).toBe("succeeded");
    } finally {
      if (savedCfg === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = savedCfg;
      server.stop(true);
    }
  });
});
