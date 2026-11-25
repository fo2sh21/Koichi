import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { REGISTRY } from "../src/protocol/registry.ts";
import type { Provider } from "../src/providers/types.ts";
import { EXIT_CODES, runExec, type ExecIO } from "../src/runtime/exec/exec.ts";
import { scripted } from "./scripted-provider.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function makeDirs(prefix: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  return { root, stateDir };
}

function capture(): { out: string[]; err: string[]; io: ExecIO } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } };
}

function readTurns(provider: Provider, stateDir: string) {
  const db = openLog(":memory:");
  return startDaemon({ stateDir, db, providerFactory: () => provider, pollMs: 10 });
}

function verifyProvider(root: string): Provider {
  return scripted(async (turn) => {
    if (turn === 0) {
      return {
        proposals: [{ tool: "read_file", args: { path: "f.txt" } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      };
    }
    if (turn === 1) {
      return {
        proposals: [{ tool: "write_file", args: { path: "f.txt", content: "v1-content" } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      };
    }
    writeFileSync(join(root, "f.txt"), "tampered-externally");
    return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
  });
}

describe("exec", () => {
  test("clean run exits 0 with the final answer on stdout", async () => {
    const { root, stateDir } = makeDirs("lma-exec-clean-");
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [{ tool: "read_file", args: { path: "f.txt" } }],
            stopReason: "continue",
            tokensIn: 1,
            tokensOut: 1,
          }
        : { finalAnswer: "file says file-bytes", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const daemon = await readTurns(provider, stateDir);
    const { out, err, io } = capture();
    try {
      const code = await runExec(["--project-root", root, "--state-dir", stateDir, "read it"], io);
      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(out.join("")).toBe("file says file-bytes\n");
      expect(err.join("")).toContain("read_file");
    } finally {
      await daemon.close();
    }
  });

  test("json output lines validate as event notifications ending with turn.ended", async () => {
    const { root, stateDir } = makeDirs("lma-exec-json-");
    const provider = scripted([{ finalAnswer: "hi", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const daemon = await readTurns(provider, stateDir);
    const { out, io } = capture();
    try {
      const code = await runExec(["--json", "--project-root", root, "--state-dir", stateDir, "say hi"], io);
      expect(code).toBe(EXIT_CODES.SUCCESS);
      const lines = out.join("").split("\n").filter((l) => l.length > 0);
      expect(lines.length).toBeGreaterThan(0);
      let lastType: string | null = null;
      for (const line of lines) {
        const msg = JSON.parse(line) as { method: string; params: unknown };
        expect(msg.method).toBe("event");
        const entry = REGISTRY[msg.method as "event"];
        expect(entry.direction).toBe("notification");
        expect(entry.params.safeParse(msg.params).success).toBe(true);
        lastType = (msg.params as { item: { type: string } }).item.type;
      }
      expect(lastType).toBe("turn.ended");
    } finally {
      await daemon.close();
    }
  });

  test("run_cmd ask exits 2 with --approve none", async () => {
    const { root, stateDir } = makeDirs("lma-exec-none-");
    const marker = join(root, "marker.txt");
    const provider = scripted([
      {
        proposals: [{ tool: "run_cmd", args: { command: "node -e \"void 0\"" } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
    ]);
    const daemon = await readTurns(provider, stateDir);
    const { out, err, io } = capture();
    try {
      const code = await runExec(
        ["--project-root", root, "--state-dir", stateDir, "--approve", "none", "run it"],
        io,
      );
      expect(code).toBe(EXIT_CODES.NEEDS_APPROVAL);
      expect(err.join("")).toContain("needs approval:");
      expect(out.join("")).toBe("");
      expect(() => readFileSync(marker)).toThrow();
    } finally {
      await daemon.close();
    }
  });

  test("verification ask completes with --approve tools", async () => {
    const { root, stateDir } = makeDirs("lma-exec-tools-");
    const daemon = await readTurns(verifyProvider(root), stateDir);
    const { out, io } = capture();
    try {
      const code = await runExec(
        ["--project-root", root, "--state-dir", stateDir, "--approve", "tools", "write it"],
        io,
      );
      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(out.join("")).toBe("done\n");
    } finally {
      await daemon.close();
    }
  });

  test("verification ask exits 1 with --approve deny", async () => {
    const { root, stateDir } = makeDirs("lma-exec-deny-");
    const daemon = await readTurns(verifyProvider(root), stateDir);
    const { out, io } = capture();
    try {
      const code = await runExec(
        ["--project-root", root, "--state-dir", stateDir, "--approve", "deny", "write it"],
        io,
      );
      expect(code).toBe(EXIT_CODES.FAILED);
      expect(out.join("")).toBe("");
    } finally {
      await daemon.close();
    }
  });

  test("denied amendment fails the turn with exit 1", async () => {
    const { root, stateDir } = makeDirs("lma-exec-fail-");
    const marker = join(root, "marker.txt");
    const provider = scripted([
      {
        proposals: [{ tool: "run_cmd", args: { command: `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, "\\\\")}', 'x')"` } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
    ]);
    const daemon = await readTurns(provider, stateDir);
    const { io } = capture();
    try {
      const code = await runExec(
        ["--project-root", root, "--state-dir", stateDir, "--approve", "deny", "run it"],
        io,
      );
      expect(code).toBe(EXIT_CODES.FAILED);
      expect(() => readFileSync(marker)).toThrow();
    } finally {
      await daemon.close();
    }
  });

  test("slash command output exits 0", async () => {
    const { root, stateDir } = makeDirs("lma-exec-slash-");
    const provider = scripted([{ finalAnswer: "unused", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const daemon = await readTurns(provider, stateDir);
    const { out, io } = capture();
    try {
      const code = await runExec(["--project-root", root, "--state-dir", stateDir, "/cost"], io);
      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(out.join("").length).toBeGreaterThan(0);
    } finally {
      await daemon.close();
    }
  });

  test("bad flag exits 3", async () => {
    const { io } = capture();
    const code = await runExec(["--bogus-flag", "hi"], io);
    expect(code).toBe(EXIT_CODES.ERROR);
  });

  test("bad state dir exits 3", async () => {
    const { root, stateDir } = makeDirs("lma-exec-baddir-");
    const badState = join(stateDir, "file");
    writeFileSync(badState, "x");
    const { io } = capture();
    const code = await runExec(["--project-root", root, "--state-dir", badState, "hi"], io);
    expect(code).toBe(EXIT_CODES.ERROR);
  });

  test("real CLI with --no-daemon emits only JSON lines on stdout", async () => {
    const { root, stateDir } = makeDirs("lma-exec-real-");
    const child = spawn(
      process.execPath,
      [
        "src/runtime/cli.ts",
        "exec",
        "--no-daemon",
        "--json",
        "--state-dir",
        stateDir,
        "--project-root",
        root,
        "--model",
        "bogus-provider-xyz",
        "hi",
      ],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c) => resolve(c ?? 3));
    });
    expect(code === EXIT_CODES.FAILED || code === EXIT_CODES.ERROR).toBe(true);
    expect(stderr.length).toBeGreaterThan(0);
    for (const line of stdout.split("\n").filter((l) => l.length > 0)) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  }, 20000);
});
