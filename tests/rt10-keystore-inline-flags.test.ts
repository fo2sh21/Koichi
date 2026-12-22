import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const ksCall = ["Bun", ".secrets", ".get('svc','acct')"].join("");

test("repeated inline flags and post-inline preloads cannot hide keystore reads", () => {
  const base = mkdtempSync(join(tmpdir(), "rt10-inline-flags-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  try {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, "evil.js"), `console.log(${ksCall});\n`, "utf8");
    writeFileSync(join(proj, "benign.js"), "console.log('ok');\n", "utf8");
    const reg = defaultRegistry();
    const opts = { registry: reg, mode: "build" as const, projectRoot: proj, stateDir };

    const denied = [
      `bun --eval="1" --eval="${ksCall}"`,
      `bun --eval="1" -e "${ksCall}"`,
      `bun --print="1" -p "${ksCall}"`,
      `bun --eval="1" --preload=./evil.js`,
      `bun --eval="1" -r ./evil.js`,
      `bun -e "1" --preload=./evil.js`,
      `node --eval="1" --eval="${ksCall}"`,
      `node --eval="1" -e "${ksCall}"`,
      `node --eval="1" --require=./evil.js`,
      `node --eval="1" -r ./evil.js`,
      `node --print="1" --require=./evil.js`,
      `node --eval="1" --import=./evil.js`,
      `node --eval="1" --loader=./evil.js`,
      `node -e "1" -r ./evil.js`,
      `node -p "1" --require=./evil.js`,
      `node -p -r ./evil.js "1"`,
      `node --print --require ./evil.js "1"`,
      `node -p -e "${ksCall}"`,
    ];
    const bypassed: string[] = [];
    for (const command of denied) {
      const v = check("run_cmd", { command }, opts);
      if (v.verdict !== "deny") bypassed.push(`${command} => ${v.verdict}`);
    }
    expect(bypassed).toEqual([]);

    const allowed = [
      `node -e "console.log(1)"`,
      `node -p "1 + 1"`,
      `node -p "-1"`,
      `node -p -r ./benign.js "1"`,
      `node -pe "1 + 1"`,
      `bun -e "console.log(1)"`,
      `node --eval="1" --require=./benign.js`,
      `node -e "1" -r ./benign.js`,
      `bun --eval="1" --preload=./benign.js`,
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
