import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";

const processUrl = new URL("../src/outside/process.ts", import.meta.url).href;
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-stop-on-exit-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

async function waitForText(path: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (existsSync(path)) {
        const text = readFileSync(path, "utf8").trim();
        if (text.length > 0) return text;
      }
    } catch {}
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function gone(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(40);
  return !isPidAlive(pid);
}

describe("a forced stop while the harness exits", () => {
  test.if(process.platform === "win32")("still kills the server tree after process.exit during the snapshot wait", async () => {
    const dir = mkdtempSync(join(base, "t-"));
    const work = join(dir, "work");
    mkdirSync(work);
    const serverPidFile = join(dir, "server.pid");
    const childPidFile = join(dir, "child.pid");
    const serverScript = join(dir, "server.mjs");
    writeFileSync(
      serverScript,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
writeFileSync(${JSON.stringify(serverPidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    const harness = join(dir, "harness.ts");
    writeFileSync(
      harness,
      `
import { OutsideProcess } from ${JSON.stringify(processUrl)};
const proc = new OutsideProcess({
  file: process.execPath,
  args: [${JSON.stringify(serverScript)}],
  cwd: ${JSON.stringify(work)},
  env: process.env,
  startLimitMs: 5000,
  trackDescendants: true,
  onOutput: () => {},
});
proc.ready();
await Bun.sleep(500);
void proc.stop("forced stop before exit");
process.exit(0);
`,
    );
    const child = spawn(process.execPath, [harness], { stdio: "ignore", windowsHide: true });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    let serverPid = 0;
    let treePid = 0;
    try {
      const serverText = await waitForText(serverPidFile);
      const childText = await waitForText(childPidFile);
      serverPid = Number(serverText);
      treePid = Number(childText);
      expect(serverPid).toBeGreaterThan(0);
      expect(treePid).toBeGreaterThan(0);
      await exited;
      expect(await gone(serverPid, 4_000)).toBe(true);
      expect(await gone(treePid, 4_000)).toBe(true);
    } finally {
      for (const pid of [serverPid, treePid]) {
        if (pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      try {
        child.kill();
      } catch {}
    }
  }, 20_000);
});
