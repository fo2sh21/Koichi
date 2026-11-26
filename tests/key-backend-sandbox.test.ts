import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultKeyBackend, probeOsSecrets } from "../src/daemon/auth/key-store.ts";

test("tests run with a sandboxed key dir", () => {
  const dir = process.env.KOICHI_KEY_DIR ?? "";
  expect(dir.startsWith(tmpdir())).toBe(true);
});

test("KOICHI_KEY_DIR makes the default backend the file backend there", async () => {
  const prev = process.env.KOICHI_KEY_DIR;
  const dir = mkdtempSync(join(tmpdir(), "kb-sandbox-"));
  process.env.KOICHI_KEY_DIR = dir;
  try {
    const backend = await defaultKeyBackend();
    await backend.set("probe-entry", "x");
    expect(existsSync(join(dir, "probe-entry"))).toBe(true);
    expect(await backend.get("probe-entry")).toBe("x");
  } finally {
    process.env.KOICHI_KEY_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a keystore probe that never answers falls back within the timeout", async () => {
  const hung = { get: () => new Promise<string | null>(() => {}), set: async () => {}, delete: async () => true };
  const started = Date.now();
  expect(await probeOsSecrets(50, () => hung as never)).toBe(false);
  expect(Date.now() - started).toBeLessThan(2000);
});

test("a keystore probe that throws falls back", async () => {
  const broken = { get: async () => { throw new Error("no secret service"); }, set: async () => {}, delete: async () => true };
  expect(await probeOsSecrets(1000, () => broken as never)).toBe(false);
});
