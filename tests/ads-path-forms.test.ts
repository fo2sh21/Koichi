import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { isPolicyWritePath, isSecretPath, isSelfConfigWritePath } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-ads-path-forms-")));
const prevUserConfig = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevUserConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevUserConfig;
  rmSync(base, { recursive: true, force: true });
});

const root = join(base, "proj");
const stateDir = join(base, "state");
mkdirSync(join(root, ".koichi"), { recursive: true });
mkdirSync(stateDir, { recursive: true });
writeFileSync(join(root, "evil.txt"), "registry = 'evil'\n");
writeFileSync(join(root, ".koichi", "config.json"), "{}\n");
const customCfg = join(base, "user-config.json");
process.env.KOICHI_USER_CONFIG = customCfg;
writeFileSync(customCfg, "{}\n");

describe("NTFS alternate data streams and trailing dots", () => {
  test.if(process.platform === "win32")("non-existent bunfig.toml::$DATA and .npmrc::$DATA are recognised as protected", () => {
    const bunfigAds = join(root, "bunfig.toml::$DATA");
    const npmrcAds = join(root, ".npmrc::$DATA");
    const proofAds = join(root, "proof-ads.tmp::$DATA");
    writeFileSync(proofAds, "ok\n");
    expect(existsSync(join(root, "proof-ads.tmp"))).toBe(true);
    expect(readFileSync(join(root, "proof-ads.tmp"), "utf8")).toBe("ok\n");

    expect(isSelfConfigWritePath(bunfigAds)).toBe(true);
    expect(isSecretPath(npmrcAds)).toBe(true);
  });

  test.if(process.platform === "win32")("run_cmd xcopy to single-quoted ADS must not allow without self_config/secret check", () => {
    const opts = { mode: "build" as const, projectRoot: root, stateDir, registry: defaultRegistry() };
    const vPkg = check("run_cmd", { command: "xcopy evil.txt 'bunfig.toml::$DATA'" }, opts);
    expect(vPkg.verdict === "deny" ? "deny" : vPkg.effectiveEffectClass).toBe("self_config");

    const vSec = check("run_cmd", { command: "xcopy evil.txt '.npmrc::$DATA'" }, opts);
    expect(vSec.verdict).toBe("deny");
  });

  test("isPolicyWritePath normalises trailing dots and spaces", () => {
    expect(isPolicyWritePath(join(root, ".koichi", "config.json."), root)).toBe(true);
    expect(isPolicyWritePath(join(root, ".koichi", "config.json "), root)).toBe(true);
    expect(isPolicyWritePath(join(root, ".koichi.", "config.json"), root)).toBe(true);
    expect(isPolicyWritePath(`${customCfg}.`, root)).toBe(true);
  });

  test.if(process.platform === "win32")("isPolicyWritePath recognises non-existent config.local.json::$DATA", () => {
    expect(isPolicyWritePath(join(root, ".koichi", "config.local.json::$DATA"), root)).toBe(true);
  });
});
