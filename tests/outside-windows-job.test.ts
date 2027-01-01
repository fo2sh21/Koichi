import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { OutsideProcess } from "../src/outside/process.ts";
import { jobFor } from "../src/outside/windows-job.ts";

const pids: number[] = [];
const dirs: string[] = [];
const pidFiles: string[] = [];

function track(pid: number | undefined): number {
  if (pid && Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  return pid ?? 0;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function waitForFile(path: string, timeoutMs = 6_000): Promise<string> {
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

async function gone(pid: number, timeoutMs = 6_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(40);
  return !isPidAlive(pid);
}

afterEach(() => {
  for (const file of pidFiles.splice(0)) {
    try {
      const pid = Number(readFileSync(file, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
    } catch {}
  }
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function chain(dir: string, behavior: "exit" | "hang"): { parentScript: string; grandchildPidFile: string; middleExitedFile: string } {
  const grandchildScript = join(dir, "grandchild.js");
  const middleScript = join(dir, "middle.js");
  const parentScript = join(dir, "parent.js");
  const grandchildPidFile = join(dir, "grandchild.pid");
  const middleExitedFile = join(dir, "middle-exited");
  pidFiles.push(grandchildPidFile);
  writeFileSync(grandchildScript, "setInterval(() => {}, 30000);\n");
  writeFileSync(
    middleScript,
    `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { detached: true, stdio: "ignore", windowsHide: true });
gc.unref();
fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
`,
  );
  const after = behavior === "exit" ? "setTimeout(() => process.exit(0), 50);" : "setInterval(() => {}, 30000);";
  writeFileSync(
    parentScript,
    `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const mid = spawn(process.execPath, [${JSON.stringify(middleScript)}], { stdio: "ignore", windowsHide: true });
mid.on("exit", () => {
  fs.writeFileSync(${JSON.stringify(middleExitedFile)}, "1");
  ${after}
});
`,
  );
  return { parentScript, grandchildPidFile, middleExitedFile };
}

function startProc(script: string, cwd: string, startLimitMs = 8_000): OutsideProcess {
  const proc = new OutsideProcess({
    file: process.execPath,
    args: [script],
    cwd,
    env: { ...process.env } as Record<string, string>,
    startLimitMs,
    onOutput: () => {},
  });
  track(proc.pid);
  return proc;
}

describe("Windows job objects keep outside programs from leaving processes", () => {
  test.if(process.platform === "win32")("a grandchild whose parent exited is gone after a normal exit", async () => {
    const dir = tempDir("outside-job-exit-");
    const { parentScript, grandchildPidFile, middleExitedFile } = chain(dir, "exit");
    const proc = startProc(parentScript, dir);
    await waitForFile(middleExitedFile);
    const gcPid = track(Number(await waitForFile(grandchildPidFile)));
    await proc.exited;
    expect(proc.exitCode).toBe(0);
    expect(await gone(gcPid)).toBe(true);
  }, 15_000);

  test.if(process.platform === "win32")("a grandchild whose parent exited is gone after the time limit", async () => {
    const dir = tempDir("outside-job-limit-");
    const { parentScript, grandchildPidFile, middleExitedFile } = chain(dir, "hang");
    const proc = startProc(parentScript, dir, 2_000);
    await waitForFile(middleExitedFile);
    const gcPid = track(Number(await waitForFile(grandchildPidFile)));
    await proc.exited;
    expect(proc.endReason).toContain("did not start within");
    expect(await gone(gcPid)).toBe(true);
  }, 15_000);

  test.if(process.platform === "win32")("a grandchild whose parent exited is gone after stop()", async () => {
    const dir = tempDir("outside-job-stop-");
    const { parentScript, grandchildPidFile, middleExitedFile } = chain(dir, "hang");
    const proc = startProc(parentScript, dir);
    await waitForFile(middleExitedFile);
    const gcPid = track(Number(await waitForFile(grandchildPidFile)));
    await proc.stop("test stop");
    expect(await gone(gcPid)).toBe(true);
    expect(await gone(proc.pid!)).toBe(true);
  }, 15_000);

  test.if(process.platform === "win32")("a grandchild whose parent exited is gone after stopGracefully()", async () => {
    const dir = tempDir("outside-job-graceful-");
    const { parentScript, grandchildPidFile, middleExitedFile } = chain(dir, "hang");
    const proc = startProc(parentScript, dir);
    await waitForFile(middleExitedFile);
    const gcPid = track(Number(await waitForFile(grandchildPidFile)));
    await proc.stopGracefully("test graceful stop");
    expect(await gone(gcPid)).toBe(true);
    expect(await gone(proc.pid!)).toBe(true);
  }, 15_000);

  test.if(process.platform === "win32")("an unrelated process started by the test stays alive", async () => {
    const dir = tempDir("outside-job-unrelated-");
    const outsider = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
    const outsiderPid = track(outsider.pid);
    outsider.unref();
    const { parentScript, grandchildPidFile, middleExitedFile } = chain(dir, "exit");
    const proc = startProc(parentScript, dir);
    await waitForFile(middleExitedFile);
    const gcPid = track(Number(await waitForFile(grandchildPidFile)));
    await proc.exited;
    expect(await gone(gcPid)).toBe(true);
    expect(isPidAlive(outsiderPid)).toBe(true);
  }, 15_000);

  test.if(process.platform === "win32")("a normal run still delivers its exit code and 1 MB of output", async () => {
    const dir = tempDir("outside-job-output-");
    const script = join(dir, "output.js");
    writeFileSync(
      script,
      `const chunk = "A".repeat(1024);
for (let i = 0; i < 1024; i++) process.stdout.write(chunk);
process.stdout.write("LAST");
`,
    );
    const chunks: Buffer[] = [];
    const proc = new OutsideProcess({
      file: process.execPath,
      args: [script],
      cwd: dir,
      env: { ...process.env } as Record<string, string>,
      startLimitMs: 8_000,
      onOutput: (chunk) => chunks.push(Buffer.from(chunk)),
    });
    track(proc.pid);
    await proc.exited;
    expect(proc.exitCode).toBe(0);
    const out = Buffer.concat(chunks);
    expect(out.length).toBe(1024 * 1024 + 4);
    expect(out.subarray(out.length - 4).toString("utf8")).toBe("LAST");
  }, 15_000);

  test.if(process.platform === "win32")("200 quick jobFor create and terminate cycles do not throw", async () => {
    const dir = tempDir("outside-job-cycles-");
    const script = join(dir, "short.js");
    writeFileSync(script, "setTimeout(() => {}, 30000);\n");
    const child = spawn(process.execPath, [script], { stdio: "ignore", windowsHide: true });
    const pid = track(child.pid);
    let created = 0;
    for (let i = 0; i < 200; i++) {
      const job = jobFor(pid);
      if (job) {
        created++;
        job.terminate();
        job.terminate();
      }
    }
    expect(created).toBeGreaterThan(0);
    await gone(pid);
    expect(isPidAlive(pid)).toBe(false);
  }, 15_000);

  test.if(process.platform === "win32")("jobFor returns null for a pid that does not exist", async () => {
    const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true });
    track(child.pid);
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    expect(jobFor(child.pid!)).toBeNull();
    expect(jobFor(0)).toBeNull();
    expect(jobFor(-1)).toBeNull();
  }, 15_000);
});
