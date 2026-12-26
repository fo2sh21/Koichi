import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { OutsideProcess } from "../src/outside/process.ts";
import { selectOrphanPids } from "../src/outside/windows-orphans.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
const tracked: number[] = [];

afterAll(() => {
  for (const pid of tracked) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
});

function track(pid: number): void {
  if (Number.isInteger(pid) && pid > 0 && !tracked.includes(pid)) tracked.push(pid);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number, limitMs = 8_000): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function orphanScript(pidFile: string, label: string): string {
  return `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", detached: true });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
child.unref();
console.log(${JSON.stringify(label)});
`;
}

function readPid(file: string): number {
  const pid = Number(readFileSync(file, "utf8").trim());
  track(pid);
  return pid;
}

describe("selectOrphanPids time window", () => {
  test("keeps only children created between the program's start and exit", () => {
    const startedAt = 10_000;
    const exitedAt = 20_000;
    const rows = [
      { pid: 11, createdAt: 9_000 },
      { pid: 12, createdAt: startedAt - 500 },
      { pid: 13, createdAt: startedAt },
      { pid: 14, createdAt: 15_000 },
      { pid: 15, createdAt: exitedAt },
      { pid: 16, createdAt: exitedAt + 500 },
      { pid: 17, createdAt: exitedAt + 5_000 },
    ];
    expect(selectOrphanPids(rows, startedAt, exitedAt)).toEqual([13, 14, 15]);
  });

  test("leaves out missing or bad dates and invalid pids", () => {
    const rows = [
      { pid: 21, createdAt: null },
      { pid: 22, createdAt: Number.NaN },
      { pid: 23, createdAt: Number.POSITIVE_INFINITY },
      { pid: 0, createdAt: 15_000 },
      { pid: -4, createdAt: 15_000 },
      { pid: 24.5, createdAt: 15_000 },
      { pid: 25, createdAt: 15_000 },
    ];
    expect(selectOrphanPids(rows, 10_000, 20_000)).toEqual([25]);
  });

  test("a start after the exit selects nothing", () => {
    expect(selectOrphanPids([{ pid: 31, createdAt: 15_000 }], 20_000, 10_000)).toEqual([]);
  });
});

describe("detached children an outside program leaves behind", () => {
  test.if(process.platform === "win32")("launcher close stops a detached child left by a program that exited 0", async () => {
    const root = tmp("lane-u-close-");
    const proj = join(root, "proj");
    const state = join(root, "state");
    mkdirSync(proj, { recursive: true });
    mkdirSync(state, { recursive: true });
    const pidFile = join(root, "child.pid");
    const script = join(root, "spawn-child.js");
    writeFileSync(script, orphanScript(pidFile, "done"));
    const approvals = new OutsideApprovals(state);
    const item = outsideItem("guide", "leaky", { description: "d", command: process.execPath, args: [script] }, { layer: "user", definedIn: join(root, "cfg.json") });
    const launcher = new OutsideLauncher({ stateDir: state, approvals });
    approvals.approve(item, inspectItem(item, { projectRoot: proj }), person);
    try {
      const res = await launcher.run(item, { sessionId: "s1", projectRoot: proj });
      expect(res.stdout.trim()).toBe("done");
      const childPid = readPid(pidFile);
      await launcher.close();
      expect(await gone(childPid)).toBe(true);
    } finally {
      await launcher.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.if(process.platform === "win32")("stop after exit stops a detached child, and an unrelated process survives", async () => {
    const root = tmp("lane-u-direct-");
    const pidFile = join(root, "child.pid");
    const script = join(root, "spawn-child.js");
    writeFileSync(script, orphanScript(pidFile, "done"));
    const outsider = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
    if (outsider.pid) track(outsider.pid);
    outsider.unref();
    let proc: OutsideProcess | undefined;
    try {
      proc = new OutsideProcess({
        file: process.execPath,
        args: [script],
        cwd: root,
        env: process.env as Record<string, string>,
        startLimitMs: 8_000,
        onOutput: () => {},
      });
      if (proc.pid) track(proc.pid);
      await proc.exited;
      expect(proc.exitCode).toBe(0);
      const childPid = readPid(pidFile);
      await proc.stop("done");
      expect(await gone(childPid)).toBe(true);
      expect(outsider.pid).toBeGreaterThan(0);
      expect(alive(outsider.pid!)).toBe(true);
    } finally {
      await proc?.stop("cleanup");
      try {
        if (outsider.pid) process.kill(outsider.pid, "SIGKILL");
      } catch {}
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.if(process.platform === "win32")("the guide answer returns while the cleanup is still pending, and close waits for it", async () => {
    const root = tmp("lane-u-answer-");
    const proj = join(root, "proj");
    const state = join(root, "state");
    mkdirSync(proj, { recursive: true });
    mkdirSync(state, { recursive: true });
    const pidFile = join(root, "child.pid");
    const script = join(root, "spawn-child.js");
    writeFileSync(script, orphanScript(pidFile, "guide-done"));
    const approvals = new OutsideApprovals(state);
    const item = outsideItem("guide", "late", { description: "d", command: process.execPath, args: [script] }, { layer: "user", definedIn: join(root, "cfg.json") });
    const launcher = new OutsideLauncher({ stateDir: state, approvals });
    approvals.approve(item, inspectItem(item, { projectRoot: proj }), person);
    try {
      const res = await launcher.run(item, { sessionId: "s1", projectRoot: proj });
      expect(res.stdout.trim()).toBe("guide-done");
      const childPid = readPid(pidFile);
      expect(alive(childPid)).toBe(true);
      await launcher.close();
      expect(await gone(childPid)).toBe(true);
    } finally {
      await launcher.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
