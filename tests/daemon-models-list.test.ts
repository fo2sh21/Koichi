import { defaultCatalog } from "../src/tools/catalog.ts";
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listModels } from "../src/daemon/models-list.ts";

describe("models.list", () => {
  test("lists built-in providers with catalog models and key state", () => {
    const dir = mkdtempSync(join(tmpdir(), "models-list-"));
    const proj = mkdtempSync(join(tmpdir(), "models-proj-"));
    try {
      const out = listModels(dir, proj, defaultCatalog().knownTools, { OPENCODE_GO_API_KEY: "test-key" });
      const go = out.providers.find((p) => p.id === "opencode-go");
      const ds = out.providers.find((p) => p.id === "deepseek");
      expect(go?.configured).toBe(true);
      expect(go?.defaultModel).toBe("deepseek-v4.1-flash");
      expect(go?.models[0]).toBe("deepseek-v4.1-flash");
      expect(go!.models.length).toBeGreaterThan(5);
      expect(ds?.configured).toBe(false);
      expect(out.providers[0]?.configured).toBe(true);
      expect(JSON.stringify(out)).not.toContain("test-key");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(proj, { recursive: true, force: true });
    }
  });

  test("includes keyEnv from the profile and honors env keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "models-list-"));
    const proj = mkdtempSync(join(tmpdir(), "models-proj-"));
    try {
      const out = listModels(dir, proj, defaultCatalog().knownTools, { DEEPSEEK_API_KEY: "x" });
      const ds = out.providers.find((p) => p.id === "deepseek");
      expect(ds?.keyEnv).toBe("DEEPSEEK_API_KEY");
      expect(ds?.configured).toBe(true);
      const go = out.providers.find((p) => p.id === "opencode-go");
      expect(go?.keyEnv).toBe("OPENCODE_GO_API_KEY");
      expect(JSON.stringify(out)).not.toContain("\"x\"");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(proj, { recursive: true, force: true });
    }
  });
});
