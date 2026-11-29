import { describe, expect, test } from "bun:test";
import { defaultFetchJson, isGithubUrl } from "../src/runtime/update/manifest.ts";

describe("pin: update token is not forwarded off github", () => {
  test("isGithubUrl matches exact hosts only", () => {
    expect(isGithubUrl("https://api.github.com/repos/o/r/releases/latest")).toBe(true);
    expect(isGithubUrl("https://github.com/o/r/releases/download/v1/a.exe")).toBe(true);
    expect(isGithubUrl("https://github.com.evil.example/x")).toBe(false);
    expect(isGithubUrl("https://evil.example/github.com")).toBe(false);
    expect(isGithubUrl("https://github.com@evil.example/x")).toBe(false);
    expect(isGithubUrl("https://objects.githubusercontent.com/x")).toBe(false);
    expect(isGithubUrl("http://127.0.0.1:9/x")).toBe(false);
  });

  test("authorization header is stripped on a cross-origin redirect", async () => {
    const seen: (string | null)[] = [];
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seen.push(req.headers.get("authorization"));
        return Response.json({ ok: true });
      },
    });
    const redirector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.redirect(`http://127.0.0.1:${collector.port}/final`, 302);
      },
    });
    try {
      const data = await defaultFetchJson()(`http://127.0.0.1:${redirector.port}/start`, {
        Authorization: "Bearer SECRET-XYZ",
      });
      expect(data).toMatchObject({ ok: true });
      expect(seen).toEqual([null]);
    } finally {
      redirector.stop(true);
      collector.stop(true);
    }
  });

  test("resolveManifest attaches the token for github urls and omits it elsewhere", async () => {
    const { resolveManifest } = await import("../src/runtime/update/manifest.ts");
    const sent: Record<string, Record<string, string> | undefined> = {};
    const seenManifest = {
      version: "1.0.0",
      builtAt: "2026-01-01T00:00:00.000Z",
      assets: [{ platform: "win-x64", file: "a.exe", size: 1, sha256: "0".repeat(64) }],
    };
    const fetchJson = async (url: string, headers?: Record<string, string>) => {
      sent[url] = headers;
      return seenManifest;
    };
    await resolveManifest({
      flagUrl: "https://api.github.com/x",
      fetchJson,
      getToken: async () => "TOKEN-1",
    });
    await resolveManifest({
      flagUrl: "https://example.com/manifest.json",
      fetchJson,
      getToken: async () => "TOKEN-1",
    });
    expect(sent["https://api.github.com/x"]).toMatchObject({ Authorization: "Bearer TOKEN-1" });
    expect(sent["https://example.com/manifest.json"]).toBeUndefined();
  });
});
