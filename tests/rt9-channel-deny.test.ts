import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const ksCall = ["Bun", ".secrets", ".get('svc','acct')"].join("");

test("harness CLI with another state-dir still checks inline keystore use", () => {
  const base = mkdtempSync(join(tmpdir(), "rt9-channel-"));
  const stateDir = join(base, "state");
  const otherState = join(base, "other-state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  try {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(proj, { recursive: true });
    const reg = defaultRegistry();

    const denied = [
      `bun -e "${ksCall}" --state-dir ${otherState} src/runtime/cli.ts`,
      `bun --state-dir ${otherState} -e "${ksCall}" src/runtime/cli.ts`,
      `bun -e "${ksCall}" src/runtime/cli.ts --state-dir ${otherState}`,
      `node -e "${ksCall}" --state-dir ${otherState} src/runtime/cli.ts`,
      `node --eval "${ksCall}" src/runtime/cli.ts --state-dir=${otherState}`,
      `deno eval "${ksCall}" --state-dir ${otherState} src/runtime/cli.ts`,
      `sh -c "bun -e '${ksCall}' --state-dir ${otherState} src/runtime/cli.ts"`,
      `env bun -e '${ksCall}' src/runtime/cli.ts --state-dir ${otherState}`,
    ];
    const allowed = [
      `bun src/runtime/cli.ts status --state-dir ${otherState}`,
      `sh -c "koichi status --state-dir ${otherState}"`,
      `bun -e "console.log(1)" --state-dir ${otherState} src/runtime/cli.ts`,
      `node -p "1 + 1" src/runtime/cli.ts --state-dir ${otherState}`,
      `bun src/runtime/cli.ts --state-dir ${otherState} -e "${ksCall}"`,
      "bun -e \"console.log(1)\"",
    ];

    const missed: string[] = [];
    for (const command of denied) {
      const v = check("run_cmd", { command }, { registry: reg, mode: "build", projectRoot: proj, stateDir });
      if (v.verdict !== "deny") missed.push(`${command} => ${v.verdict}`);
    }
    const falselyDenied: string[] = [];
    for (const command of allowed) {
      const v = check("run_cmd", { command }, { registry: reg, mode: "build", projectRoot: proj, stateDir });
      if (v.verdict === "deny") falselyDenied.push(`${command} => ${v.verdict}: ${v.reason}`);
    }
    expect({ missed, falselyDenied }).toEqual({ missed: [], falselyDenied: [] });
  } finally {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  }
});
