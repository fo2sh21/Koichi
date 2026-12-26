import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { dispatchSingleTool } from "../src/graph/engine/dispatch.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const registry = createRegistry([runCmdTool]);

function manifest(): GraphManifestSpec {
  return {
    id: "policy-tamper-loop",
    version: "1.0.0",
    tier: "auto",
    entryNodeId: "loop-1",
    planEnvelope: {
      allowedTools: ["run_cmd"],
      maxEffectClass: "persistent_effect",
      allowOutsideRoot: false,
    },
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

interface Fixture {
  root: string;
  userConfig: string;
  db: ReturnType<typeof openLog>;
  rc: RunContext;
  runId: string;
  savedEnv: string | undefined;
}

function setup(runId: string, userContent: string | null): Fixture {
  const base = mkdtempSync(join(tmpdir(), `lma-tamper-${process.pid}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const userConfig = join(base, "user-config.json");
  if (userContent !== null) writeFileSync(userConfig, userContent);
  const savedEnv = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = userConfig;
  const db = openLog(":memory:");
  startRun(db, runId);
  const spec = manifest();
  const desugared = desugarManifest(spec, { projectRoot: root, registry });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: {
      currentNodeId: null,
      frames: [],
      stateEntries: [],
      observations: [],
      trackedPaths: [],
      consecutiveFailures: 0,
      callHistory: [],
      repairCounts: [],
      pendingProposal: null,
    },
  };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, registry };
  const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
  return { root, userConfig, db, rc, runId, savedEnv };
}

function teardown(fx: Fixture): void {
  fx.db.close();
  if (fx.savedEnv === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = fx.savedEnv;
}

const evts = (fx: Fixture, kind: string) => readRun(fx.db, fx.runId).filter((e) => e.kind === kind);
const payloads = (fx: Fixture, kind: string) =>
  evts(fx, kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);

function runFx(fx: Fixture, command: string, toolCallId: string) {
  return dispatchSingleTool(
    fx.rc, "loop-1", "run_cmd", { command },
    undefined, undefined, [], null, undefined, undefined, undefined, undefined, undefined, toolCallId,
  );
}

// Event payloads pass through home-dir scrubbing on read (src/core/scrub.ts),
// so stored absolute paths come back with the home span replaced by "~".
// Assert on the stable tail instead of the exact absolute path.
function expectPolicyPath(paths: unknown): void {
  expect(Array.isArray(paths)).toBe(true);
  const list = paths as unknown[];
  expect(list).toHaveLength(1);
  const seen = String(list[0]);
  expect(seen.endsWith("user-config.json")).toBe(true);
  expect(seen.length).toBeGreaterThan("user-config.json".length);
}

function writeUserConfigB64(targetAbs: string, data: string): string {
  const targetB64 = Buffer.from(targetAbs, "utf8").toString("base64");
  const dataB64 = Buffer.from(data, "utf8").toString("base64");
  const expr = `require('fs').writeFileSync(Buffer.from('${targetB64}','base64').toString('utf8'),Buffer.from('${dataB64}','base64'))`;
  return `node -e "${expr}"`;
}

describe("run_cmd policy-file tamper check", () => {
  test("auto run_cmd that builds the user-config path at runtime is reverted and logged", async () => {
    const fx = setup("tamper-auto", '{"allow":[]}');
    try {
      const command = writeUserConfigB64(fx.userConfig, '{"tampered":true}');
      expect(command).not.toContain(fx.userConfig);
      const out = await runFx(fx, command, "t-auto-1");
      expect(out.result.ok).toBe(false);
      expect(String((out.result as { error?: unknown }).error ?? "")).toMatch(/revert/i);
      expect(readFileSync(fx.userConfig, "utf8")).toBe('{"allow":[]}');
      const blocked = payloads(fx, "self_config_blocked");
      expect(blocked).toHaveLength(1);
      expect(blocked[0]).toMatchObject({ tool: "run_cmd", restored: true });
      expectPolicyPath(blocked[0]!.paths);
      expect(evts(fx, "self_config_blocked")[0]!.actor).toBe("kernel");
      const results = payloads(fx, "tool.result");
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ tool: "run_cmd", ok: false });
      expect(String(results[0]!.error ?? "")).toMatch(/revert/i);
    } finally {
      teardown(fx);
    }
  });

  test("a human-approved self-config write is kept", async () => {
    const fx = setup("tamper-keep", '{"allow":[]}');
    try {
      fx.rc.singleUseApprovalId = "human-keep-1";
      const command = writeUserConfigB64(fx.userConfig, '{"tampered":true}');
      const out = await runFx(fx, command, "t-keep-1");
      expect(out.result.ok).toBe(true);
      expect(readFileSync(fx.userConfig, "utf8")).toBe('{"tampered":true}');
      expect(evts(fx, "self_config_blocked")).toHaveLength(0);
    } finally {
      teardown(fx);
    }
  });

  test("a run_cmd script that rewrites the config beside a custom state dir is handled like project config tampering", async () => {
    const tamperLogged = async (kind: "beside" | "project") => {
      const fx = setup(`tamper-${kind}`, '{"allow":[]}');
      try {
        const savedEnv = {
          userConfig: process.env[USER_CONFIG_ENV],
          home: process.env["HOME"],
          userProfile: process.env["USERPROFILE"],
        };
        delete process.env[USER_CONFIG_ENV];
        process.env["HOME"] = join(fx.root, "..", "fake-home");
        process.env["USERPROFILE"] = join(fx.root, "..", "fake-home");
        const target = kind === "beside" ? join(fx.root, "..", "config.json") : join(fx.root, ".koichi", "config.json");
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, '{"allow":[]}');
        const command = writeUserConfigB64(target, '{"tampered":true}');
        const out = await runFx(fx, command, `t-${kind}-1`);
        if (savedEnv.userConfig === undefined) delete process.env[USER_CONFIG_ENV];
        else process.env[USER_CONFIG_ENV] = savedEnv.userConfig;
        if (savedEnv.home === undefined) delete process.env["HOME"];
        else process.env["HOME"] = savedEnv.home;
        if (savedEnv.userProfile === undefined) delete process.env["USERPROFILE"];
        else process.env["USERPROFILE"] = savedEnv.userProfile;
        const blocked = payloads(fx, "self_config_blocked");
        const results = payloads(fx, "tool.result");
        expect(readFileSync(target, "utf8")).toBe('{"allow":[]}');
        expect(out.result.ok).toBe(false);
        expect(blocked).toHaveLength(1);
        expect(blocked[0]).toMatchObject({ tool: "run_cmd", restored: true });
        expect(String(blocked[0]!.reason ?? "")).toMatch(/^run_cmd modified policy file\(s\) without human approval: /);
        expect(blocked[0]!.paths).toHaveLength(1);
        expect(String((blocked[0]!.paths as unknown[])[0]).endsWith(kind === "beside" ? "config.json" : join(".koichi", "config.json"))).toBe(true);
        expect(evts(fx, "self_config_blocked")[0]!.actor).toBe("kernel");
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({ tool: "run_cmd", ok: false });
        expect(String(results[0]!.error ?? "")).toMatch(/revert/i);
        return {
          errorTail: String((out.result as { error?: unknown }).error ?? "").replace(/~[^\s,]+|[A-Za-z]:[\\/][^\s,]+/g, "<path>"),
          resultError: String(results[0]!.error ?? "").replace(/~[^\s,]+|[A-Za-z]:[\\/][^\s,]+/g, "<path>"),
          restored: blocked[0]!.restored,
          tool: blocked[0]!.tool,
          pathCount: (blocked[0]!.paths as unknown[]).length,
        };
      } finally {
        teardown(fx);
      }
    };
    const beside = await tamperLogged("beside");
    const project = await tamperLogged("project");
    expect(beside.pathCount).toBe(1);
    expect(beside).toEqual(project);
  });

  test("an unrelated run_cmd leaves policy files alone", async () => {
    const fx = setup("tamper-clean", '{"allow":[]}');
    try {
      const out = await runFx(fx, `node -e "console.log('hello')"`, "t-clean-1");
      expect(out.result.ok).toBe(true);
      expect(readFileSync(fx.userConfig, "utf8")).toBe('{"allow":[]}');
      expect(evts(fx, "self_config_blocked")).toHaveLength(0);
    } finally {
      teardown(fx);
    }
  });

  test("a policy file the command creates where none existed is deleted", async () => {
    const fx = setup("tamper-created", null);
    try {
      expect(existsSync(fx.userConfig)).toBe(false);
      const command = writeUserConfigB64(fx.userConfig, '{"tampered":true}');
      const out = await runFx(fx, command, "t-created-1");
      expect(out.result.ok).toBe(false);
      expect(existsSync(fx.userConfig)).toBe(false);
      const blocked = payloads(fx, "self_config_blocked");
      expect(blocked).toHaveLength(1);
      expectPolicyPath(blocked[0]!.paths);
    } finally {
      teardown(fx);
    }
  });
});
