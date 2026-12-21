import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { trustProjectConfig } from "../src/config/trust.ts";
import { resolveCliLiveOptions } from "../src/runtime/cli-live.ts";
import { collectRealEnvContext } from "../src/runtime/doctor/env/context.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("#294: doctor ignores trusted project .koichi/config.json softWindow while runtime honors it", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt7-a7-"));
  dirs.push(base);
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const userCfgPath = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(proj, ".koichi"), { recursive: true });

  writeFileSync(userCfgPath, JSON.stringify({ provider: "anthropic", providers: { anthropic: { apiKey: "test-key" } } }));
  const projCfgText = JSON.stringify({ context: { softWindow: 80_000 } });
  writeFileSync(join(proj, ".koichi", "config.json"), projCfgText);
  trustProjectConfig(stateDir, proj, sha256Hex(projCfgText));

  const prev = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = userCfgPath;
  const db = openLog(":memory:");
  try {
    const live = resolveCliLiveOptions(defaultCatalog(), [], stateDir, proj);
    expect(live.ok).toBe(true);
    const runtimeSoft = live.ok ? live.modelOpts.profile?.governor?.softWindow : undefined;
    expect(runtimeSoft).toBe(80_000);

    const docCtx = await collectRealEnvContext({ stateDir, harnessRoot: "", configPath: userCfgPath, projectRoot: proj, db });
    const docSoft = docCtx.contextWindow!("anthropic")!.soft;
    expect(docSoft).toBe(runtimeSoft!);
  } finally {
    if (prev === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prev;
    db.close();
  }
});
