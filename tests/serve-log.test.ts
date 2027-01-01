import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { daemonLogPath, type DaemonLogRecord } from "../src/daemon/daemon-log.ts";
import { withServeLog } from "../src/runtime/serve-log.ts";

const RUNTIME = join(import.meta.dir, "..", "src", "runtime");
let dir = "";
let stateDir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serve-log-"));
  stateDir = join(dir, "state");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function records(): DaemonLogRecord[] {
  return readFileSync(daemonLogPath(stateDir), "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as DaemonLogRecord);
}

function runServeBody(body: string) {
  const file = join(dir, "body.ts");
  writeFileSync(
    file,
    `import { withServeLog } from ${JSON.stringify(pathToFileURL(join(RUNTIME, "serve-log.ts")).href)};
     await withServeLog(["serve", "--state-dir", ${JSON.stringify(stateDir)}], async () => { ${body} });`,
  );
  return spawnSync(process.execPath, [file], { encoding: "utf8", timeout: 15000 });
}

describe("serve log", () => {
  test("an uncaught exception is logged with its stack and exits 1", () => {
    const out = runServeBody(`setTimeout(() => { throw new Error("boom in a timer"); }, 1); await new Promise((r) => setTimeout(r, 10000));`);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("boom in a timer");
    const last = records().at(-1)!;
    expect(last.level).toBe("error");
    expect(last.msg).toContain("uncaught exception");
    expect(last.msg).toContain("boom in a timer");
    expect(last.msg).toContain("body.ts");
  });

  test("an unhandled rejection is logged and exits 1", () => {
    const out = runServeBody(`void Promise.reject(new Error("nobody caught this")); await new Promise((r) => setTimeout(r, 10000));`);
    expect(out.status).toBe(1);
    expect(records().at(-1)!.msg).toMatch(/unhandled rejection[^]*nobody caught this/);
  });

  test("console errors and warnings reach the log and stderr, never stdout", () => {
    const out = runServeBody(`console.error("turn failed for %s", "s1"); console.warn("careful");`);
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("turn failed for s1");
    expect(records().map((r) => [r.level, r.msg.replace(/version .*\)/, "version)")])).toEqual([
      ["info", "daemon starting (version)"],
      ["error", "turn failed for s1"],
      ["warn", "careful"],
      ["info", "daemon stopped"],
    ]);
  });

  test("the real serve command logs a database it cannot open", () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "harness.db"), "not a database ".repeat(200));
    const out = spawnSync(process.execPath, [join(RUNTIME, "cli.ts"), "serve", "--state-dir", stateDir, "--idle-exit-ms", "100"], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(out.status).toBe(1);
    const last = records().at(-1)!;
    expect(last.level).toBe("error");
    expect(last.msg).toContain("daemon failed");
  });

  test("puts console and process handlers back", async () => {
    const before = [console.error, console.warn, process.listenerCount("uncaughtException"), process.listenerCount("unhandledRejection")];
    await withServeLog(["serve", "--state-dir", stateDir], async () => undefined);
    await expect(
      withServeLog(["serve", "--state-dir", stateDir], () => Promise.reject(new Error("no start"))),
    ).rejects.toThrow("no start");
    expect([console.error, console.warn, process.listenerCount("uncaughtException"), process.listenerCount("unhandledRejection")]).toEqual(before);
  });

  test("other commands are left alone", async () => {
    await withServeLog(["doctor", "--state-dir", stateDir], async () => undefined);
    expect(() => records()).toThrow();
  });
});
