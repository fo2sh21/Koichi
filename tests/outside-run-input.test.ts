import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher, OutsideRunError } from "../src/outside/launch.ts";
import { OutsideProcessError } from "../src/outside/process.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
const launchers: OutsideLauncher[] = [];
let count = 0;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-run-input-")));
});
afterEach(async () => {
  for (const launcher of launchers.splice(0)) await launcher.close();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function setup(script: string | ((root: string) => string)) {
  const root = join(base, `t-${++count}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const scriptPath = join(root, "program.js");
  writeFileSync(scriptPath, typeof script === "string" ? script : script(root));
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  launchers.push(launcher);
  const item = outsideItem(
    "hook",
    "job",
    { job: "notify", command: process.execPath, args: [scriptPath] },
    { layer: "user", definedIn: join(root, "user.json") },
  );
  approvals.approve(item, inspectItem(item, { projectRoot }), person);
  return { root, projectRoot, stateDir, approvals, launcher, item };
}

async function failure(call: Promise<unknown>): Promise<OutsideRunError> {
  try {
    await call;
  } catch (e) {
    if (e instanceof OutsideRunError) return e;
    throw e;
  }
  throw new Error("the run did not fail");
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return !isPidAlive(pid);
}

const READ_ALL = `
const parts = [];
process.stdin.on("data", (chunk) => parts.push(chunk));
process.stdin.on("end", () => {
  const text = Buffer.concat(parts).toString("utf8");
  process.stdout.write(JSON.stringify({ text, length: Buffer.concat(parts).length }));
});
`;

describe("run with input", () => {
  test("writes input, closes stdin, and returns what the program answered", async () => {
    const { launcher, item, projectRoot } = setup(READ_ALL);
    const text = await launcher.run(item, { sessionId: "s1", projectRoot, input: "hello\nworld" });
    expect(JSON.parse(text.stdout)).toEqual({ text: "hello\nworld", length: 11 });
    const bytes = await launcher.run(item, { sessionId: "s1", projectRoot, input: new TextEncoder().encode("raw bytes") });
    expect(JSON.parse(bytes.stdout)).toEqual({ text: "raw bytes", length: 9 });
    const counting = setup(`
let length = 0;
process.stdin.on("data", (chunk) => { length += chunk.length; });
process.stdin.on("end", () => process.stdout.write(String(length)));
`);
    const big = "a".repeat(1024 * 1024);
    const large = await counting.launcher.run(counting.item, { sessionId: "s1", projectRoot: counting.projectRoot, limitMs: 10_000, input: big });
    expect(large.stdout).toBe(String(1024 * 1024));
  });

  test("a program that exits without reading 1 MB of input still succeeds", async () => {
    const { launcher, item, projectRoot } = setup("process.exit(0);\n");
    const result = await launcher.run(item, { sessionId: "s1", projectRoot, input: "x".repeat(1024 * 1024) });
    expect(result.stdout).toBe("");
    await new Promise((r) => setTimeout(r, 100));
  });

  test("a hanging program is stopped at the limit, leaving no process or child behind", async () => {
    const { launcher, item, projectRoot, root } = setup((dir) => {
      const pidFile = join(dir, "pids.json").replace(/\\/g, "\\\\");
      return `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
fs.writeFileSync("${pidFile}", JSON.stringify({ self: process.pid, child: child.pid }));
process.stdout.write("started");
setInterval(() => {}, 1000);
`;
    });
    const err = await failure(launcher.run(item, { sessionId: "s1", projectRoot, limitMs: 500, input: "y".repeat(1024 * 1024) }));
    expect(err).toBeInstanceOf(OutsideProcessError);
    expect(err.cause).toBe("timeout");
    expect(err.message).toContain("500 ms");
    expect(err.stdout).toBe("started");
    expect(err.stderrTail).toBe("");
    const pids = JSON.parse(readFileSync(join(root, "pids.json"), "utf8")) as { self: number; child: number };
    expect(await gone(pids.self)).toBe(true);
    expect(await gone(pids.child)).toBe(true);
  });

  test("too much output with input is an output error, never a shortened answer", async () => {
    const { launcher, item, projectRoot } = setup(`
let n = 0;
const timer = setInterval(() => {
  process.stdout.write("z".repeat(600));
  if (++n === 4) { clearInterval(timer); process.exit(0); }
}, 5);
`);
    const err = await failure(launcher.run(item, { sessionId: "s1", projectRoot, input: "go", maxOutputBytes: 1000 }));
    expect(err.cause).toBe("output");
    expect(err.message).toContain("more than 1000 bytes");
    expect(err.stdout.length).toBeLessThanOrEqual(1000);
  });

  test("a failed exit keeps stdout, stderr tail and cause", async () => {
    const { launcher, item, projectRoot } = setup(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("partial out");
  process.stderr.write("some warning");
  process.exit(7);
});
`);
    const err = await failure(launcher.run(item, { sessionId: "s1", projectRoot, input: "x" }));
    expect(err).toBeInstanceOf(OutsideProcessError);
    expect(err.cause).toBe("exit");
    expect(err.stdout).toBe("partial out");
    expect(err.stderrTail).toContain("some warning");
    expect(err.message).toContain("exited with code 7");
    expect(err.message).toContain("some warning");
  });

  test("aborting the signal stops the program and reports cancelled", async () => {
    const pre = setup("setInterval(() => {}, 1000);\n");
    const controller = new AbortController();
    controller.abort();
    const before = await failure(pre.launcher.run(pre.item, { sessionId: "s1", projectRoot: pre.projectRoot, signal: controller.signal }));
    expect(before.cause).toBe("cancelled");
    expect(before.message).toBe("cancelled");
    expect(before.stdout).toBe("");
    expect(before.stderrTail).toBe("");

    const pidFile = "pids.json";
    const mid = setup((dir) => `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(join(dir, pidFile))}, String(process.pid));
setInterval(() => {}, 1000);
`);
    const running = new AbortController();
    const pending = mid.launcher.run(mid.item, {
      sessionId: "s1",
      projectRoot: mid.projectRoot,
      input: "x".repeat(1024 * 1024),
      signal: running.signal,
      limitMs: 10_000,
    });
    for (let i = 0; i < 100 && !existsSync(join(mid.root, pidFile)); i++) await new Promise((r) => setTimeout(r, 20));
    running.abort();
    const after = await failure(pending);
    expect(after.cause).toBe("cancelled");
    expect(after.message).toContain("stopped: cancelled");
    const pid = Number(readFileSync(join(mid.root, pidFile), "utf8"));
    expect(await gone(pid)).toBe(true);
  });
});
