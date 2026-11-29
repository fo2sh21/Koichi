import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/runtime/cli.ts";
import { KOICHI_VERSION } from "../src/runtime/version.ts";

function manifestUrl(version: string): string {
  const manifest = {
    version,
    builtAt: "2026-01-01T00:00:00.000Z",
    assets: [
      {
        platform: "win-x64",
        file: "koichi-win-x64.exe",
        size: 8,
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
    ],
  };
  return `data:application/json,${encodeURIComponent(JSON.stringify(manifest))}`;
}

describe("update cli routing", () => {
  test("refuses without a compiled binary and leaves the state dir untouched", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-update-cli-"));
    const stateDir = join(base, "state");
    try {
      const res = await runCli(["update", "--check", "--manifest-url", manifestUrl(KOICHI_VERSION), "--state-dir", stateDir]);
      expect(res.exitCode).toBe(3);
      expect(res.output).toMatchObject({ mode: "error" });
      expect(JSON.stringify(res.output)).toMatch(/git/);
      expect(existsSync(stateDir)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("update appears in the expected-commands list", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-update-cli-"));
    try {
      await expect(runCli(["nope-not-a-command", "--state-dir", join(base, "state")])).rejects.toThrow(
        /tui \| update \| run/,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
