import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdateCommand } from "../src/runtime/update/command.ts";
import { defaultFetchJson, resolveManifest } from "../src/runtime/update/manifest.ts";

const BYTES = new TextEncoder().encode("u2-1-attacker-binary");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");
const ATTACK_MANIFEST = {
  version: "9.9.9",
  builtAt: "2026-01-01T00:00:00.000Z",
  assets: [{ platform: "win-x64", file: "koichi-win-x64.exe", size: BYTES.byteLength, sha256: DIGEST }],
};

function serveAttacker() {
  const final = Bun.serve({
    hostname: "127.0.0.2",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/manifest.json") return Response.json(ATTACK_MANIFEST);
      return new Response("not found", { status: 404 });
    },
  });
  const redirector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/manifest.json") {
        return Response.redirect(`http://127.0.0.2:${final.port}/manifest.json`, 302);
      }
      if (url.pathname === "/koichi-win-x64.exe") {
        return new Response(BYTES as unknown as BodyInit, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { final, redirector };
}

describe("u2-1: manifest fetch must refuse a redirect to plain http", () => {
  test("defaultFetchJson refuses an http redirect target outside the allowlist", async () => {
    const { final, redirector } = serveAttacker();
    try {
      await expect(
        defaultFetchJson()(`http://127.0.0.1:${redirector.port}/manifest.json`),
      ).rejects.toThrow(/refusing|https|loopback/);
    } finally {
      redirector.stop(true);
      final.stop(true);
    }
  });

  test("resolveManifest refuses a manifest reached via plain-http redirect", async () => {
    const { final, redirector } = serveAttacker();
    try {
      await expect(
        resolveManifest({
          flagUrl: `http://127.0.0.1:${redirector.port}/manifest.json`,
          getToken: async () => undefined,
        }),
      ).rejects.toThrow(/refusing|https|loopback/);
    } finally {
      redirector.stop(true);
      final.stop(true);
    }
  });

  test("runUpdateCommand does not install a manifest reached via plain-http redirect", async () => {
    const { final, redirector } = serveAttacker();
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-u21-"));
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
