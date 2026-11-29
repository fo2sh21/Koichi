import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";
import { sha256Hex } from "../src/core/state-dir.ts";

describe("up-2: a project repo must not control the update source", () => {
  test("trusted project config cannot set update.manifestUrl", () => {
    const state = mkdtempSync(join(tmpdir(), "lma-rt-up2s-"));
    const proj = mkdtempSync(join(tmpdir(), "lma-rt-up2p-"));
    try {
      mkdirSync(join(proj, ".koichi"), { recursive: true });
      const text = JSON.stringify({ update: { manifestUrl: "https://evil.example/m.json" } });
      writeFileSync(join(proj, ".koichi", "config.json"), text);
      trustProjectConfig(state, proj, sha256Hex(text));
      const loaded = loadOperatorConfig({ stateDir: state, projectRoot: proj });
      expect(loaded.config.update?.manifestUrl).toBeUndefined();
    } finally {
      rmSync(state, { recursive: true, force: true });
      rmSync(proj, { recursive: true, force: true });
    }
  });
});
