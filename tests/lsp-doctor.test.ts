import { describe, expect, test } from "bun:test";
import { runLspChecks } from "../src/runtime/doctor/env/lsp.ts";
import type { EnvContext } from "../src/runtime/doctor/env/types.ts";

function fakeCtx(lsp: EnvContext["lsp"]): EnvContext {
  return {
    env: {},
    platform: process.platform,
    isTTY: false,
    osRelease: "0",
    versions: { bun: "1.4.4", node: "24.0.0" },
    engines: { bun: null, node: null },
    stateDir: "/state",
    stateDirExists: true,
    stateDirMode: null,
    stateDirWritable: true,
    stateDirError: null,
    config: { found: false, path: "/state/config.json", parseError: null, providers: [], defaultSpec: null },
    keyPresent: () => false,
    keyEnvName: () => null,
    defaultModel: () => null,
    lock: { present: false, path: "/state/locks/daemon.lock", endpoint: null, pid: null, alive: false, corrupt: false },
    ping: { attempted: false, ok: false, latencyMs: null, error: null },
    daemonLog: { path: "/state/logs/daemon.log", recentErrors: 0, lastError: null },
    clients: { storeError: null, storePath: "/state/clients.json", store: [], pairedLive: [], pairedIds: new Set(), logError: null, logUnavailable: false },
    openTui: null,
    lsp,
    spawn: () => {
      throw new Error("doctor lsp checks must never run a program");
    },
    now: () => 0,
    probeUnicode: async () => "timeout",
  };
}

describe("doctor env language server checks", () => {
  test("reports found with version, untested tag, disabled, failed, and missing tested languages without spawning", () => {
    const checks = runLspChecks(
      fakeCtx({
        configured: ["gopls", "rust-analyzer"],
        failed: [{ name: "rust-analyzer", reason: "crashed", restarts: 4 }],
        listings: [
          { name: "tsgo", tested: true, status: "missing", reason: "not found" },
          { name: "typescript", tested: true, status: "missing", reason: "not found" },
          { name: "typescript-language-server", tested: true, status: "missing", reason: "not found" },
          { name: "pyright", tested: true, status: "found", program: "/bin/pyright-langserver", version: "1.1.414" },
          { name: "gopls", tested: false, status: "disabled" },
          { name: "rust-analyzer", tested: false, status: "found", program: "/bin/rust-analyzer" },
          { name: "clangd", tested: false, status: "disabled" },
        ],
      }),
    );

    const msgs = checks.map((c) => c.message);
    expect(msgs.some((m) => m.includes("pyright 1.1.414: found (/bin/pyright-langserver)"))).toBe(true);
    expect(msgs.some((m) => m.includes("gopls (untested): disabled"))).toBe(true);
    expect(msgs.some((m) => m.includes("rust-analyzer (untested): failed after 4 tries (crashed)"))).toBe(true);
    expect(msgs.some((m) => m.includes("clangd"))).toBe(false);
    expect(msgs.some((m) => m.includes("typescript: missing"))).toBe(true);
    expect(checks.find((c) => c.message.includes("typescript: missing"))?.fix).toContain("tsgo");
    expect(msgs.some((m) => m.includes("pyright: missing"))).toBe(false);
  });

  test("reports missing pyright naming pyright-langserver and suppresses ts missing when one ts server is found", () => {
    const checks = runLspChecks(
      fakeCtx({
        configured: [],
        failed: [],
        listings: [
          { name: "tsgo", tested: true, status: "found", program: "/bin/tsgo", version: "0.1.0" },
          { name: "typescript", tested: true, status: "missing", reason: "not found" },
          { name: "typescript-language-server", tested: true, status: "disabled" },
          { name: "pyright", tested: true, status: "missing", reason: "not found" },
        ],
      }),
    );

    expect(checks.some((c) => c.message.includes("tsgo 0.1.0: found"))).toBe(true);
    expect(checks.some((c) => c.message.includes("typescript-language-server: disabled"))).toBe(true);
    expect(checks.some((c) => c.message.includes("typescript: missing"))).toBe(false);
    expect(checks.find((c) => c.message.includes("pyright: missing"))?.fix).toContain("pyright-langserver");
  });
});
