import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdateCommand } from "../src/runtime/update/command.ts";
import { downloadAsset } from "../src/runtime/update/download.ts";

const BYTES = new TextEncoder().encode("u2-2-attacker-binary");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");

function serveRedirectedAsset() {
  const final = Bun.serve({
    hostname: "127.0.0.2",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/asset.exe") {
        return new Response(BYTES as unknown as BodyInit, {
          status: 200,
          headers: { "content-length": String(BYTES.byteLength) },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const redirector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/manifest.json") {
        return Response.json({
          version: "9.9.9",
          builtAt: "2026-01-01T00:00:00.000Z",
          assets: [{ platform: "win-x64", file: "asset.exe", size: BYTES.byteLength, sha256: DIGEST }],
        });
      }
      if (url.pathname === "/asset.exe") {
        return Response.redirect(`http://127.0.0.2:${final.port}/asset.exe`, 302);
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { final, redirector };
}

describe("u2-2: asset download must refuse a redirect to plain http", () => {
  test("downloadAsset refuses bytes reached via plain-http redirect", async () => {
    const { final, redirector } = serveRedirectedAsset();
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-u22-"));
    try {
      await expect(
        downloadAsset({
          url: `http://127.0.0.1:${redirector.port}/asset.exe`,
          expectedSize: BYTES.byteLength,
          sha256: DIGEST,
          destPath: join(dir, "out.tmp"),
        }),
      ).rejects.toThrow(/refusing|https|loopback/);
    } finally {
      redirector.stop(true);
      final.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runUpdateCommand does not install an asset reached via plain-http redirect", async () => {
    const { final, redirector } = serveRedirectedAsset();
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-u22-"));
    try {
      const exe = join(dir, "koichi.exe");
      writeFileSync(exe, "original-binary");
      const res = await runUpdateCommand(
        ["--yes", "--manifest-url", `http://127.0.0.1:${redirector.port}/manifest.json`],
        { stateDir: join(dir, "state") },
        {
          currentVersion: "1.0.0",
          compiled: true,
          platform: "win-x64",
          exePath: exe,
          getToken: async () => undefined,
          settleDaemon: async () => ({ action: "absent", message: "none" }),
          stdout: () => {},
        },
      ).catch(() => ({ exitCode: 1 }));
      expect(res.exitCode).not.toBe(0);
      expect(readFileSync(exe).toString()).toBe("original-binary");
    } finally {
      redirector.stop(true);
      final.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
