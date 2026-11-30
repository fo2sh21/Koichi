import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdateCommand, UPDATE_EXIT } from "../src/runtime/update/command.ts";
import { defaultFetchJson, GITHUB_MANIFEST_ASSET, GITHUB_RELEASES_URL, resolveManifest } from "../src/runtime/update/manifest.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const BYTES = new TextEncoder().encode("private-new-binary");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");
const MANIFEST = {
  version: "2.0.0",
  builtAt: "2026-01-01T00:00:00.000Z",
  assets: [{ platform: "win-x64", file: "koichi-win-x64.exe", size: BYTES.byteLength, sha256: DIGEST }],
};
const EXE_API = "https://api.github.com/repos/o/r/releases/assets/11";
const MANIFEST_API = "https://api.github.com/repos/o/r/releases/assets/12";
const MANIFEST_BROWSER = "https://github.com/o/r/releases/download/v2.0.0/manifest.json";
const RELEASE = {
  assets: [
    { name: "koichi-win-x64.exe", url: EXE_API, browser_download_url: "https://github.com/o/r/releases/download/v2.0.0/koichi-win-x64.exe" },
    { name: GITHUB_MANIFEST_ASSET, url: MANIFEST_API, browser_download_url: MANIFEST_BROWSER },
  ],
};

type Call = { url: string; headers?: Record<string, string> };

function releaseFetchJson(calls: Call[]) {
  return async (url: string, headers?: Record<string, string>): Promise<unknown> => {
    calls.push({ url, ...(headers ? { headers } : {}) });
    if (url === GITHUB_RELEASES_URL) return RELEASE;
    if (url === MANIFEST_API || url === MANIFEST_BROWSER) return MANIFEST;
    throw new Error(`unexpected fetch ${url}`);
  };
}

describe("update from a private github repo", () => {
  test("with a token the manifest asset is fetched through the asset api as octet-stream", async () => {
    const calls: Call[] = [];
    const resolved = await resolveManifest({ fetchJson: releaseFetchJson(calls), getToken: async () => "tok-p" });
    expect(resolved.authenticated).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([GITHUB_RELEASES_URL, MANIFEST_API]);
    expect(calls[1]!.headers).toEqual({ Accept: "application/octet-stream", Authorization: "Bearer tok-p" });
  });

  test("without a token the public download url is used with no headers", async () => {
    const calls: Call[] = [];
    const resolved = await resolveManifest({ fetchJson: releaseFetchJson(calls), getToken: async () => undefined });
    expect(resolved.authenticated).toBe(false);
    expect(calls.map((c) => c.url)).toEqual([GITHUB_RELEASES_URL, MANIFEST_BROWSER]);
    expect(calls[1]!.headers).toBeUndefined();
  });

  test("defaultFetchJson keeps a caller Accept header on api.github.com", async () => {
    let sent: Record<string, string> = {};
    const fetchJson = defaultFetchJson(1000, async (_url, init) => {
      sent = init?.headers as Record<string, string>;
      return Response.json(MANIFEST);
    });
    await fetchJson(MANIFEST_API, { Accept: "application/octet-stream", Authorization: "Bearer t" });
    expect(sent["Accept"]).toBe("application/octet-stream");
    await fetchJson(GITHUB_RELEASES_URL, { Authorization: "Bearer t" });
    expect(sent["Accept"]).toBe("application/vnd.github+json");
  });

  test("the binary download sends the token to the asset api and asks for the token once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-upd-priv-"));
    dirs.push(dir);
    const exe = join(dir, "koichi.exe");
    writeFileSync(exe, "old-binary");
    const downloads: Call[] = [];
    let tokenCalls = 0;
    const res = await runUpdateCommand(["--yes"], { stateDir: join(dir, "state") }, {
      fetchJson: releaseFetchJson([]),
      fetchFn: async (url, init) => {
        downloads.push({ url, headers: init?.headers as Record<string, string> });
        return new Response(BYTES as unknown as BodyInit, { status: 200 });
      },
      configManifestUrl: undefined,
      loadConfigManifestUrl: () => undefined,
      currentVersion: "1.0.0",
      platform: "win-x64",
      compiled: true,
      stdinTTY: true,
      exePath: exe,
      settleDaemon: async () => ({ action: "shutdown-requested", message: "idle; released" }),
      stdout: () => {},
      getToken: async () => {
        tokenCalls++;
        return "tok-bin";
      },
    });
    expect(res.exitCode).toBe(UPDATE_EXIT.SUCCESS);
    expect(readFileSync(exe, "utf8")).toBe("private-new-binary");
    expect(downloads).toEqual([{ url: EXE_API, headers: { Accept: "application/octet-stream", Authorization: "Bearer tok-bin" } }]);
    expect(tokenCalls).toBe(1);
    expect(JSON.stringify(res.output)).not.toContain("tok-bin");
  });
});
