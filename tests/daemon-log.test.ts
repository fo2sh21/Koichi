import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonLogPath, readDaemonLog, writeDaemonLog, type DaemonLogRecord } from "../src/daemon/daemon-log.ts";

const HOUR = 60 * 60 * 1000;
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "daemon-log-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function records(): DaemonLogRecord[] {
  return readFileSync(daemonLogPath(dir), "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as DaemonLogRecord);
}

describe("daemon log", () => {
  test("writes one JSON record per message, newlines included", () => {
    writeDaemonLog(dir, "error", "first\nsecond", { now: 0 });
    writeDaemonLog(dir, "info", "third", { now: 0 });
    expect(records()).toEqual([
      { t: "1970-01-01T00:00:00.000Z", pid: process.pid, level: "error", msg: "first\nsecond" },
      { t: "1970-01-01T00:00:00.000Z", pid: process.pid, level: "info", msg: "third" },
    ]);
  });

  test("removes secrets and terminal escapes, even in a message that gets cut", () => {
    const start = ["sk", "ant", "a1B2"].join("-");
    const secret = `${start}${"a1B2".repeat(8)}`;
    writeDaemonLog(dir, "error", `\x1b[31mcall failed\x1b[0m with ${secret}`);
    writeDaemonLog(dir, "error", `${"x ".repeat(3990)}${secret}`);
    const text = readFileSync(daemonLogPath(dir), "utf8");
    expect(text).not.toContain(start);
    expect(text).not.toContain("[31m");
    expect(records()[0]!.msg).toContain("call failed");
  });

  test("cuts a very long message", () => {
    writeDaemonLog(dir, "error", "word ".repeat(10000));
    expect(records()[0]!.msg.length).toBeLessThan(8100);
  });

  test("rotates a full file and keeps one old copy", () => {
    for (let i = 0; i < 50; i++) writeDaemonLog(dir, "error", `message ${i}`, { maxFileBytes: 500 });
    expect(readdirSync(join(dir, "logs")).sort()).toEqual(["daemon.log", "daemon.log.1"]);
    expect(statSync(daemonLogPath(dir)).size).toBeLessThan(700);
    expect(records().at(-1)!.msg).toBe("message 49");
  });

  test("does not throw when the folder cannot be used", () => {
    writeFileSync(join(dir, "logs"), "a file, not a folder");
    expect(() => writeDaemonLog(dir, "error", "lost")).not.toThrow();
  });

  test("reads recent errors only and skips broken lines", () => {
    const now = 100 * HOUR;
    writeDaemonLog(dir, "error", "old", { now: now - 30 * HOUR });
    writeDaemonLog(dir, "error", "recent", { now: now - 2 * HOUR });
    writeDaemonLog(dir, "warn", "only a warning", { now });
    writeFileSync(daemonLogPath(dir), "{broken\n", { flag: "a" });
    const view = readDaemonLog(dir, now);
    expect(view.recentErrors).toBe(1);
    expect(view.lastError?.msg).toBe("recent");
  });

  test("still finds an error that was just rotated away", () => {
    writeDaemonLog(dir, "error", "the crash");
    writeDaemonLog(dir, "info", "started", { maxFileBytes: 1 });
    expect(readDaemonLog(dir).lastError?.msg).toBe("the crash");
  });

  test("reading creates nothing", () => {
    expect(readDaemonLog(dir)).toEqual({ path: daemonLogPath(dir), recentErrors: 0, lastError: null });
    expect(existsSync(join(dir, "logs"))).toBe(false);
  });
});
