import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { check, setAlwaysAllow, type CheckOptions } from "../src/gateway/gateway.ts";
import { ALLOW_ALL_AUTO } from "../src/gateway/grants.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { auditRun, runCli } from "../src/runtime/cli.ts";
import type { Classification, EffectClass, ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-allowall-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root);
  mkdirSync(ext);
  writeFileSync(join(root, ".env"), "SECRET=1");
  return { root, ext, stateDir: join(base, "state") };
}

function stub(name: string, effectClass: EffectClass, over: Partial<ToolDef> = {}): ToolDef {
  return {
    name,
    description: name,
    inputSchema: z.strictObject({ url: z.string().optional() }),
    schemaVersion: 1,
    tier: effectClass === "network_call" ? "network" : "write",
    effectClass,
    validate: () => null,
    run: () => "ok",
    ...over,
  };
}

const get = (readOnly: boolean): Classification => ({
  effectClass: "network_call",
  readOnly,
  grantKey: "web",
  outsideWrite: false,
  runsProjectCode: false,
});

const registry = createRegistry([
  ...defaultRegistry().tools.values(),
  ...(["network_call", "external_service", "opaque", "self_config", "persistent_effect"] as const).map((c) => stub(`s_${c}`, c)),
  stub("web_get", "network_call", { classify: () => get(true), classifyRange: ["network_call"] }),
  stub("web_post", "network_call", { classify: () => get(false), classifyRange: ["network_call"] }),
  stub("irrev", "file_write", { reversibility: "irreversible" }),
]);

function opts(root: string, ext: string, stateDir: string, over: Partial<CheckOptions> = {}): CheckOptions {
  return { mode: "build", projectRoot: root, stateDir, registry, outsideRootPolicy: { allowedRoots: [ext] }, ...over };
}

describe("allow-all", () => {
  test("covers every always-ask class and irreversible calls", () => {
    const { root, ext, stateDir } = setup();
    for (const c of ["network_call", "external_service", "opaque", "self_config", "persistent_effect"]) {
      expect(check(`s_${c}`, {}, opts(root, ext, stateDir)).verdict).toBe("ask");
      const v = check(`s_${c}`, {}, opts(root, ext, stateDir, { alwaysAllow: true }));
      expect(v.verdict).toBe("allow");
      expect(v.autoApprovedBy).toBe("allow-all");
    }
    expect(check("irrev", {}, opts(root, ext, stateDir)).askScope).toBe("irreversible");
    expect(check("irrev", {}, opts(root, ext, stateDir, { alwaysAllow: true })).verdict).toBe("allow");
  });

  test("auto-approves a plan-envelope amendment", () => {
    const { root, ext, stateDir } = setup();
    const planEnvelope = { allowedTools: ["read_file"], maxEffectClass: "read" as const };
    const args = { path: "a.txt", content: "x" };
    expect(check("write_file", args, opts(root, ext, stateDir, { planEnvelope })).askScope).toBe("amendment");
    const v = check("write_file", args, opts(root, ext, stateDir, { planEnvelope, alwaysAllow: true }));
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("allow-all");
  });

  test("hard denies and plan mode still apply", () => {
    const { root, ext, stateDir } = setup();
    expect(check("read_file", { path: ".env" }, opts(root, ext, stateDir, { alwaysAllow: true })).verdict).toBe("deny");
    expect(check("write_file", { path: "a.txt", content: "x" }, opts(root, ext, stateDir, { alwaysAllow: true, mode: "plan" })).verdict).toBe("deny");
  });

  test("a read-only network call is allowed in default mode and other network calls ask", () => {
    const { root, ext, stateDir } = setup();
    expect(check("web_get", { url: "https://example.invalid" }, opts(root, ext, stateDir)).verdict).toBe("allow");
    expect(check("web_post", { url: "https://example.invalid" }, opts(root, ext, stateDir)).askScope).toBe("always_ask_class");
  });

  test("the CLI takes --allow-all as the flag name", async () => {
    const { root, ext, stateDir } = setup();
    const m = join(root, "..", "m.json");
    const dbPath = join(root, "..", "runs.db");
    writeFileSync(m, JSON.stringify(buildDirectGraph({ id: "aa", tool: "write_file", args: { path: join(ext, "out.txt"), content: "ok" } })));
    mkdirSync(stateDir);
    const out = await runCli(["run", m, "--run-id", "aa", "--allow-all", "--db", dbPath, "--state-dir", stateDir, "--project-root", root, "--allowed-roots", ext]);
    expect((out.output as { status: string }).status).toBe("succeeded");
    expect(readFileSync(join(ext, "out.txt"), "utf8")).toBe("ok");
    const db = openLog(dbPath);
    expect(readRun(db, "aa").filter((e) => e.kind === "grant.recorded")).toHaveLength(1);
    db.close();
  });

  test("an unattended auto run refuses allow-all", async () => {
    const { root, stateDir } = setup();
    const db = openLog(":memory:");
    const m = { ...buildDirectGraph({ id: "auto", tool: "read_file", args: { path: "a.txt" } }), tier: "auto" as const };
    await expect(runGraph(db, "auto-aa", m, { mode: "build", projectRoot: root, stateDir, alwaysAllow: true })).rejects.toThrow(ALLOW_ALL_AUTO);
    expect(db.query("SELECT id FROM runs").all()).toHaveLength(0);
    db.close();
  });

  test("the old flag keeps its outside-root meaning and does not skip other asks", () => {
    const { root, ext, stateDir } = setup();
    const db = openLog(":memory:");
    startRun(db, "old");
    setAlwaysAllow(db, "old", true, "user");
    const o = opts(root, ext, stateDir, { db, runId: "old" });
    writeFileSync(join(ext, "in.txt"), "x");
    expect(check("read_file", { path: join(ext, "in.txt") }, o).verdict).toBe("allow");
    expect(check("irrev", {}, o).askScope).toBe("irreversible");
    expect(check("s_self_config", {}, o).askScope).toBe("always_ask_class");
    db.close();
  });

  test("an allow-all run performs an irreversible write without pausing and audits clean", async () => {
    const { root, stateDir } = setup();
    const db = openLog(":memory:");
    const m = buildDirectGraph({ id: "irr", tool: "write_file", args: { path: "irr.txt", content: "done" } });
    m.nodes = m.nodes.map((n) => (n.kind === "act" ? { ...n, reversibility: "irreversible" as const } : n));
    const out = await runGraph(db, "irr", m, { mode: "build", projectRoot: root, stateDir, alwaysAllow: true, approvePlan: true });
    expect(out.status).toBe("succeeded");
    expect(readFileSync(join(root, "irr.txt"), "utf8")).toBe("done");
    const approved = readRun(db, "irr").filter((e) => e.kind === "tool.approved").map((e) => JSON.parse(e.payload));
    expect(approved.map((p) => p.autoApprovedBy)).toEqual(["allow-all"]);
    expect(auditRun(db, "irr", stateDir, defaultRegistry()).ok).toBe(true);
    db.close();
  });
});
