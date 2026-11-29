import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdateCommand, UPDATE_EXIT } from "../src/runtime/update/command.ts";
import { oldExePath } from "../src/runtime/update/swap.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-update-cmd-"));
  tmpRoots.push(dir);
  return dir;
}

function exeScratch(): string {
  return join(scratch(), "koichi.exe");
}

const BYTES = new TextEncoder().encode("fake-new-binary");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");

function manifestOf(version: string): unknown {
  return {
    version,
    builtAt: "2026-01-01T00:00:00.000Z",
    assets: [{ platform: "win-x64", file: "koichi-win-x64.exe", size: BYTES.byteLength, sha256: DIGEST }],
  };
}

function fetchJsonOf(manifest: unknown): (url: string) => Promise<unknown> {
  return async () => manifest;
}

function fetchBytes(): (url: string) => Promise<Response> {
  return async () => new Response(BYTES as unknown as BodyInit, { status: 200 });
}

const noToken = { getToken: async () => undefined };

describe("runUpdateCommand", () => {
  test("refuses without a compiled binary unless tests inject an exe path", async () => {
    const res = await runUpdateCommand(["--check", "--manifest-url", "https://x.example/m.json"], { stateDir: "/state" }, {
      fetchJson: async () => {
        throw new Error("must not fetch when refusing");
      },
      currentVersion: "1.0.0",
      platform: "win-x64",
      ...noToken,
    });
    expect(res.exitCode).toBe(UPDATE_EXIT.NOT_COMPILED);
    expect(res.output).toMatchObject({ mode: "error" });
    expect(JSON.stringify(res.output)).toMatch(/git/);
  });

  test("an explicit exe path bypasses the compiled check", async () => {
    const res = await runUpdateCommand(["--check", "--manifest-url", "https://x.example/m.json"], { stateDir: "/state" }, {
      fetchJson: fetchJsonOf(manifestOf("1.0.0")),
      currentVersion: "1.0.0",
      platform: "win-x64",
      compiled: false,
      exePath: exeScratch(),
      ...noToken,
    });
    expect(res.exitCode).toBe(UPDATE_EXIT.SUCCESS);
    expect(res.output).toMatchObject({ mode: "check", upToDate: true });
  });

  test("--check reports up to date when versions match", async () => {
    const res = await runUpdateCommand(["--check", "--manifest-url", "https://x.example/m.json"], { stateDir: "/state" }, {
      fetchJson: fetchJsonOf(manifestOf("1.0.0")),
      currentVersion: "1.0.0",
      platform: "win-x64",
      exePath: exeScratch(),
      ...noToken,
    });
    expect(res.exitCode).toBe(UPDATE_EXIT.SUCCESS);
    expect(res.output).toMatchObject({ mode: "check", current: "1.0.0", latest: "1.0.0", upToDate: true, source: "flag" });
  });

  test("--check reports an available update without downloading and exits 10", async () => {
    let fetched = 0;
    const res = await runUpdateCommand(["--check", "--manifest-url", "https://x.example/sub/m.json"], { stateDir: "/state" }, {
      fetchJson: async () => {
        fetched++;
        return manifestOf("1.0.1");
      },
      currentVersion: "1.0.0",
      platform: "win-x64",
      compiled: false,
      exePath: exeScratch(),
      fetchFn: async () => {
        throw new Error("must not download during --check");
      },
      ...noToken,
    });
    expect(fetched).toBe(1);
    expect(res.exitCode).toBe(UPDATE_EXIT.AVAILABLE);
    expect(res.output).toMatchObject({
      mode: "check",
      current: "1.0.0",
      latest: "1.0.1",
      upToDate: false,
      downloadUrl: "https://x.example/sub/koichi-win-x64.exe",
    });
  });

  test("non-tty without --yes runs the check only and says to pass --yes", async () => {
    const res = await runUpdateCommand([], { stateDir: "/state" }, {
      fetchJson: fetchJsonOf(manifestOf("2.0.0")),
      configManifestUrl: "https://config.example/m.json",
      currentVersion: "1.0.0",
      platform: "win-x64",
      compiled: true,
      exePath: exeScratch(),
      stdinTTY: false,
      fetchFn: async () => {
        throw new Error("must not download without confirmation");
      },
      ...noToken,
    });
    expect(res.exitCode).toBe(UPDATE_EXIT.AVAILABLE);
    expect(res.output).toMatchObject({ mode: "check", upToDate: false });
    expect(JSON.stringify(res.output)).toMatch(/--yes/);
  });

  test("an older manifest counts as up to date", async () => {
    const res = await runUpdateCommand(["--check"], { stateDir: "/state" }, {
      fetchJson: fetchJsonOf(manifestOf("0.9.0")),
      configManifestUrl: "https://config.example/m.json",
      currentVersion: "1.0.0",
      platform: "win-x64",
      exePath: exeScratch(),
      ...noToken,
    });
    expect(res.output).toMatchObject({ mode: "check", upToDate: true, source: "config" });
  });

  test("a real update downloads, swaps, and settles the daemon", async () => {
    const exe = exeScratch();
    writeFileSync(exe, "old-binary");
    const lines: string[] = [];
    const res = await runUpdateCommand(["--yes"], { stateDir: "/state" }, {
      fetchJson: fetchJsonOf(manifestOf("2.0.0")),
      fetchFn: fetchBytes(),
      configManifestUrl: "https://config.example/m.json",
      currentVersion: "1.0.0",
      platform: "win-x64",
      compiled: true,
      stdinTTY: true,
      exePath: exe,
      settleDaemon: async () => ({ action: "shutdown-requested", message: "idle; released" }),
      stdout: (s) => lines.push(s),
      ...noToken,
    });
    expect(res.exitCode).toBe(UPDATE_EXIT.SUCCESS);
    expect(readFileSync(exe).toString()).toBe("fake-new-binary");
    expect(readFileSync(oldExePath(exe), "utf8")).toBe("old-binary");
    expect(res.output).toMatchObject({
      mode: "update",
      previous: "1.0.0",
      updatedTo: "2.0.0",
      oldExecutable: oldExePath(exe),
      daemon: { action: "shutdown-requested" },
    });
    expect(lines.join("")).toContain("downloading");
  });

  test("declining the prompt aborts without touching the binary", async () => {
    const exe = exeScratch();
    writeFileSync(exe, "old-binary");
    await expect(
      runUpdateCommand([], { stateDir: "/state" }, {
        fetchJson: fetchJsonOf(manifestOf("2.0.0")),
        configManifestUrl: "https://config.example/m.json",
        currentVersion: "1.0.0",
        platform: "win-x64",
        compiled: true,
        stdinTTY: true,
        exePath: exe,
        confirm: async () => false,
        ...noToken,
      }),
    ).rejects.toThrow(/cancelled/);
    expect(readFileSync(exe, "utf8")).toBe("old-binary");
    expect(existsSync(oldExePath(exe))).toBe(false);
  });

  test("an authenticated github check never leaks the token", async () => {
    const secret = "SECRET-TOKEN-CMD-456";
    const res = await runUpdateCommand(
      ["--check", "--manifest-url", "https://api.github.com/repos/x/y/manifest.json"],
      { stateDir: "/state" },
      {
        fetchJson: fetchJsonOf(manifestOf("2.0.0")),
        currentVersion: "1.0.0",
        platform: "win-x64",
        compiled: true,
        exePath: exeScratch(),
        getToken: async () => secret,
      },
    );
    expect(res.exitCode).toBe(UPDATE_EXIT.AVAILABLE);
    expect(res.output).toMatchObject({ mode: "check", upToDate: false });
    expect(JSON.stringify(res.output)).not.toContain(secret);
  });

  test("rejects unknown flags and missing state dir", async () => {
    await expect(runUpdateCommand(["--frobnicate"], { stateDir: "/state" })).rejects.toThrow(/usage/);
    await expect(
      runUpdateCommand(["--check"], {}, {
        fetchJson: fetchJsonOf(manifestOf("1.0.0")),
        currentVersion: "1.0.0",
        exePath: exeScratch(),
        ...noToken,
      }),
    ).rejects.toThrow(/usage/);
  });
});
