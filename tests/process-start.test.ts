import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  cachedProcessStartTimeMs,
  getProcessStartTimeMs,
  getProcessStartTimeMsWithFallback,
} from "../src/core/process-start.ts";

async function spawnSleeper(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  return child;
}

describe("process start time", () => {
  test("this process start time agrees with the clock", () => {
    const ms = getProcessStartTimeMs(process.pid);
    expect(ms).not.toBeNull();
    expect(Math.abs(ms! - (Date.now() - process.uptime() * 1000))).toBeLessThan(3000);
  });

  test("a child process start time agrees with the clock", async () => {
    const before = Date.now();
    const child = await spawnSleeper();
    const after = Date.now();
    try {
      const ms = getProcessStartTimeMs(child.pid!);
      expect(ms).not.toBeNull();
      expect(ms!).toBeGreaterThanOrEqual(before - 500);
      expect(ms!).toBeLessThanOrEqual(after + 500);
    } finally {
      child.kill();
    }
  });

  test("a pid that does not exist gives null", () => {
    expect(getProcessStartTimeMs(2147483005)).toBeNull();
  });

  test("on windows the direct read does not start PowerShell", async () => {
    if (process.platform !== "win32") return;
    const before = Date.now();
    const child = await spawnSleeper();
    const after = Date.now();
    try {
      let fallbackCalls = 0;
      const ms = getProcessStartTimeMsWithFallback(child.pid!, () => {
        fallbackCalls++;
        return null;
      });
      expect(ms).not.toBeNull();
      expect(ms!).toBeGreaterThanOrEqual(before - 500);
      expect(ms!).toBeLessThanOrEqual(after + 500);
      expect(fallbackCalls).toBe(0);
    } finally {
      child.kill();
    }
    let calls = 0;
    const fallbackMs = getProcessStartTimeMsWithFallback(2147483001, () => {
      calls++;
      return 1_700_000_000_000;
    });
    expect(calls).toBe(1);
    expect(fallbackMs).toBe(1_700_000_000_000);
  });

  test("a null lookup is not cached but a found value is", () => {
    const pid = 2147483003;
    expect(cachedProcessStartTimeMs(pid, () => null)).toBeNull();
    expect(cachedProcessStartTimeMs(pid, () => 1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(cachedProcessStartTimeMs(pid, () => 1_800_000_000_000)).toBe(1_700_000_000_000);
  });
});
