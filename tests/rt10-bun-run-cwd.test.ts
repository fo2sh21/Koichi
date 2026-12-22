import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const ksCall = ["Bun", ".secrets", ".get('svc','acct')"].join("");

test("bun run and --cwd resolve script files before scanning for keystore access", () => {
  const base = mkdtempSync(join(tmpdir(), "rt10-bun-cwd-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  try {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(proj, "sub"), { recursive: true });
    writeFileSync(join(proj, "run"), "console.log('file named run');\n", "utf8");
    writeFileSync(join(proj, "evil.js"), `console.log(${ksCall});\n`, "utf8");
    writeFileSync(join(proj, "sub", "sub_evil.js"), `console.log(${ksCall});\n`, "utf8");
    writeFileSync(join(proj, "sub", "benign.js"), "console.log('ok');\n", "utf8");
    const reg = defaultRegistry();
    const opts = { registry: reg, mode: "build" as const, projectRoot: proj, stateDir };

    const denied = [
      "bun run evil.js",
      "bun --cwd sub sub_evil.js",
      "bun --cwd=sub sub_evil.js",
      'bun --cwd sub -r ./sub_evil.js -e "1"',
      "bun --cwd sub run sub_evil.js",
      "bun --preload ./sub_evil.js --cwd sub ./benign.js",
      "bun -r ./sub_evil.js --cwd=sub ./benign.js",
    ];
    const bypassed: string[] = [];
    for (const command of denied) {
      const v = check("run_cmd", { command }, opts);
      if (v.verdict !== "deny") bypassed.push(`${command} => ${v.verdict}`);
    }
    expect(bypassed).toEqual([]);

    const allowed = [
      "bun run build",
      "bun --cwd sub run benign.js",
      "bun --cwd=sub benign.js",
      "bun --preload ./benign.js --cwd sub ./benign.js",
      "node --cwd sub benign.js",
      'bun -e "console.log(1)"',
    ];
    const overBlocked: string[] = [];
    for (const command of allowed) {
      const v = check("run_cmd", { command }, opts);
      if (v.verdict === "deny") overBlocked.push(`${command} => ${v.reason ?? v.verdict}`);
    }
    expect(overBlocked).toEqual([]);
  } finally {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  }
});
