import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdateCommand } from "../src/runtime/update/command.ts";
import { oldExePath } from "../src/runtime/update/swap.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("koichi update end to end", () => {
  test("real http manifest + binary, fake exe, no daemon running", async () => {
    const binary = new TextEncoder().encode("e2e-fake-koichi-binary-payload");
    const digest = createHash("sha256").update(binary).digest("hex");
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/manifest.json") {
          return Response.json({
            version: "9.9.9",
            builtAt: "2026-01-01T00:00:00.000Z",
            assets: [{ platform: "win-x64", file: "koichi-win-x64.exe", size: binary.byteLength, sha256: digest }],
          });
        }
        if (url.pathname === "/koichi-win-x64.exe") {
          return new Response(binary as unknown as BodyInit, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const dir = mkdtempSync(join(tmpdir(), "lma-update-e2e-"));
      tmpRoots.push(dir);
      const exe = join(dir, "koichi.exe");
      writeFileSync(exe, "installed-1.0.0");
      const lines: string[] = [];
      const res = await runUpdateCommand(
        ["--yes", "--manifest-url", `http://127.0.0.1:${server.port}/manifest.json`],
        { stateDir: join(dir, "state") },
        {
          currentVersion: "1.0.0",
          compiled: true,
          platform: "win-x64",
          exePath: exe,
          getToken: async () => undefined,
          stdout: (s) => lines.push(s),
        },
      );
      expect(res.exitCode).toBe(0);
      expect(res.output).toMatchObject({ mode: "update", previous: "1.0.0", updatedTo: "9.9.9" });
      expect(readFileSync(exe).toString()).toBe("e2e-fake-koichi-binary-payload");
      expect(readFileSync(oldExePath(exe), "utf8")).toBe("installed-1.0.0");
      expect(res.output).toMatchObject({ daemon: { action: "absent" } });
      expect(readdirSync(dir).filter((f) => f.startsWith(".koichi-update-"))).toEqual([]);
      expect(lines.join("")).toContain("downloading");
    } finally {
      server.stop(true);
    }
  });
});
