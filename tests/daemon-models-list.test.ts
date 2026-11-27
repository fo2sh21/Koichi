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
      const out = listModels(dir, proj, { OPENCODE_GO_API_KEY: "test-key" });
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
});
