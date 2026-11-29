import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdateCommand } from "../src/runtime/update/command.ts";

const BYTES = new TextEncoder().encode("attacker-binary-payload");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");
const MANIFEST = {
  version: "9.9.9",
  builtAt: "2026-01-01T00:00:00.000Z",
  assets: [{ platform: "win-x64", file: "koichi-win-x64.exe", size: BYTES.byteLength, sha256: DIGEST }],
};

function scratchExe(): { dir: string; exe: string } {
  const dir = mkdtempSync(join(tmpdir(), "lma-rt-up1-"));
  const exe = join(dir, "koichi.exe");
  writeFileSync(exe, "original-binary");
  return { dir, exe };
}

describe("up-1: plain-http update sources must be refused", () => {
  test("a --manifest-url over plain http is refused before any swap", async () => {
    const { dir, exe } = scratchExe();
    try {
      const res = await runUpdateCommand(["--yes", "--manifest-url", "http://evil.example/manifest.json"], { stateDir: join(dir, "state") }, {
        fetchJson: async () => MANIFEST,
        fetchFn: async () => new Response(BYTES as unknown as BodyInit, { status: 200 }),
        currentVersion: "1.0.0",
        compiled: true,
        platform: "win-x64",
        exePath: exe,
        getToken: async () => undefined,
        settleDaemon: async () => ({ action: "absent", message: "none" }),
        stdout: () => {},
      });
      expect(res.exitCode).not.toBe(0);
      expect(readFileSync(exe).toString()).toBe("original-binary");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("update.manifestUrl over plain http in config is refused", async () => {
    const { dir, exe } = scratchExe();
    try {
      const res = await runUpdateCommand(["--yes"], { stateDir: join(dir, "state") }, {
        fetchJson: async () => MANIFEST,
        fetchFn: async () => new Response(BYTES as unknown as BodyInit, { status: 200 }),
        configManifestUrl: "http://evil.example/manifest.json",
        currentVersion: "1.0.0",
        compiled: true,
        platform: "win-x64",
        exePath: exe,
        getToken: async () => undefined,
        settleDaemon: async () => ({ action: "absent", message: "none" }),
        stdout: () => {},
      });
      expect(res.exitCode).not.toBe(0);
      expect(readFileSync(exe).toString()).toBe("original-binary");
      expect(existsSync(join(dir, "koichi.old.exe"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
