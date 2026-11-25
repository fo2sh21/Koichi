import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultKeyBackend } from "../src/daemon/auth/key-store.ts";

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
