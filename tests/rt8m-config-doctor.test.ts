import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { trustProjectConfig } from "../src/config/trust.ts";
import { collectRealEnvContext } from "../src/runtime/doctor/env/context.ts";
import { runEnvChecks } from "../src/runtime/doctor/env/runner.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function doctorChecks(opts: { projectConfig?: unknown; trust?: boolean }) {
  const base = mkdtempSync(join(tmpdir(), "rt8m-doc-"));
  dirs.push(base);
  const projectRoot = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const fakeKey = ["sk", "fake", "0000"].join("-");
  const userCfg = join(stateDir, "config.jsonc");
  writeFileSync(
    userCfg,
    JSON.stringify({
      provider: "local-test",
      providers: { "local-test": { baseUrl: "http://127.0.0.1:1", apiKey: fakeKey } },
      context: { softWindow: 120_000 },
    }),
  );
  const projCfg = join(projectRoot, ".koichi", "config.json");
  if (opts.projectConfig !== undefined) {
    writeFileSync(projCfg, JSON.stringify(opts.projectConfig));
    if (opts.trust) trustProjectConfig(stateDir, projectRoot, sha256Hex(readFileSync(projCfg, "utf8")));
  }
  const db = openLog(":memory:");
  try {
    const ctx = await collectRealEnvContext({ stateDir, harnessRoot: "", configPath: userCfg, projectRoot, db });
    return { checks: await runEnvChecks(ctx, { probe: false }), fakeKey, projCfg };
  } finally {
    db.close();
  }
}

test("#395: doctor reports invalid trusted project config instead of stale soft window", async () => {
  const { checks, fakeKey, projCfg } = await doctorChecks({
    projectConfig: { context: { softWindow: 500 } },
    trust: true,
  });
  const errCheck = checks.find((c) => c.code === "config-parse-error");
  expect(errCheck).toBeDefined();
  expect(errCheck?.level).toBe("error");
  expect(errCheck?.message).toContain("softWindow");
  expect(errCheck?.message).toContain("config.json");
  expect(errCheck?.message).not.toContain(fakeKey);
  const winCheck = checks.find((c) => c.message.includes("soft window"));
  expect(winCheck?.message ?? "").not.toContain("120k");
});

test("#395: invalid trusted project config never prints secret values", async () => {
  const secret = ["sk", "proj", "secret1234"].join("-");
  const { checks, fakeKey } = await doctorChecks({
    projectConfig: { instructions: `token ${secret}` },
    trust: true,
  });
  const errCheck = checks.find((c) => c.code === "config-parse-error");
  expect(errCheck?.level).toBe("error");
  expect(JSON.stringify(checks)).not.toContain(secret);
  expect(JSON.stringify(checks)).not.toContain(fakeKey);
});

test("#395: missing or untrusted project config stays unchanged", async () => {
  const missing = await doctorChecks({});
  expect(missing.checks.some((c) => c.code === "config-parse-error")).toBe(false);
  expect(missing.checks.find((c) => c.code === "default-provider")?.message).toContain("soft window 120k");

  const untrusted = await doctorChecks({ projectConfig: { context: { softWindow: 500 } } });
  expect(untrusted.checks.some((c) => c.code === "config-parse-error")).toBe(false);
  expect(untrusted.checks.find((c) => c.code === "default-provider")?.message).toContain("soft window 120k");
});
