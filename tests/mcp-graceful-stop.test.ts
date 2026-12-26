import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { LauncherTransport } from "../src/mcp/transport.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
let project: string;
let stateDir: string;
let approvals: OutsideApprovals;
let launcher: OutsideLauncher;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-graceful-stop-")));
});
beforeEach(() => {
  const dir = mkdtempSync(join(base, "t-"));
  project = join(dir, "project");
  stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  approvals = new OutsideApprovals(stateDir);
  launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
});
afterEach(async () => {
  await launcher.close();
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

async function gone(pid: number, maxWaitMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(30);
  return !isPidAlive(pid);
}

async function waitForFile(path: string, maxWaitMs = 4_000): Promise<string> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8").trim();
      if (text.length > 0) return text;
    } catch {}
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function serverItem(name: string, script: string, extraArgs: string[] = []): OutsideItem {
  const file = join(project, `${name}.mjs`);
  writeFileSync(file, script);
  return outsideItem(
    "mcp-server",
    name,
    { command: process.execPath, args: [file, ...extraArgs] },
    { layer: "user", definedIn: join(base, "config.json") },
  );
}

function approve(item: OutsideItem): void {
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
}

function saveOnEndScript(saveFile: string, childPidFile: string, delayMs = 120): string {
  return `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { stdin } from "node:process";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
stdin.resume();
stdin.on("end", () => {
  setTimeout(() => {
    writeFileSync(${JSON.stringify(saveFile)}, "saved");
    process.exit(0);
  }, ${delayMs});
});
`;
}

describe("graceful stop for MCP servers", () => {
  test("normal close ends input, lets the server save, then stops children it left", async () => {
    const saveFile = join(project, "saved.txt");
    const childPidFile = join(project, "child.pid");
    const item = serverItem("saver", saveOnEndScript(saveFile, childPidFile));
    approve(item);
    const transport = new LauncherTransport({ launcher, item, sessionId: "s1", projectRoot: project });
    await transport.start();
    transport.ready();
    const childPid = Number((await waitForFile(childPidFile)).trim());
    expect(isPidAlive(childPid)).toBe(true);

    await transport.close();
    expect(existsSync(saveFile)).toBe(true);
    expect(readFileSync(saveFile, "utf8")).toBe("saved");
    expect(await gone(childPid)).toBe(true);
  });

  test("several servers that ignore input end are waited for at the same time", async () => {
    const stubborn = `setInterval(() => {}, 1000);`;
    const itemA = serverItem("stubborn-a", stubborn);
    const itemB = serverItem("stubborn-b", stubborn);
    approve(itemA);
    approve(itemB);
    const tA = new LauncherTransport({ launcher, item: itemA, sessionId: "s1", projectRoot: project });
    const tB = new LauncherTransport({ launcher, item: itemB, sessionId: "s1", projectRoot: project });
    await tA.start();
    await tB.start();
    tA.ready();
    tB.ready();
    const pidA = tA.pid!;
    const pidB = tB.pid!;

    const started = Date.now();
    await Promise.all([tA.close(), tB.close()]);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1_800);
    expect(elapsed).toBeLessThan(4_500);
    expect(await gone(pidA, 500)).toBe(true);
    expect(await gone(pidB, 500)).toBe(true);
  }, 10_000);

  test("removing approval still stops the server at once without waiting", async () => {
    const saveFile = join(project, "removed-save.txt");
    const childPidFile = join(project, "removed-child.pid");
    const item = serverItem("removed", saveOnEndScript(saveFile, childPidFile, 30));
    approve(item);
    const transport = new LauncherTransport({ launcher, item, sessionId: "s1", projectRoot: project });
    await transport.start();
    transport.ready();
    const childPid = Number((await waitForFile(childPidFile)).trim());
    const pid = transport.pid!;
    const started = Date.now();
    approvals.remove("mcp-server", "removed");
    expect(await gone(pid, 3_000)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await gone(childPid, 3_000)).toBe(true);
    expect(existsSync(saveFile)).toBe(false);
  });

  test("a call timeout still kills the server at once", async () => {
    const saveFile = join(project, "timeout-save.txt");
    const childPidFile = join(project, "timeout-child.pid");
    const item = serverItem("slow", saveOnEndScript(saveFile, childPidFile, 30));
    approve(item);
    const proc = launcher.start(item, {
      sessionId: "s1",
      projectRoot: project,
      gracefulStop: true,
      onOutput: () => {},
    });
    proc.ready();
    const childPid = Number((await waitForFile(childPidFile)).trim());
    const started = Date.now();
    const answer = proc.call(new Promise(() => {}), { limitMs: 100, stallMs: 1_000, maxOutputBytes: 10_000 }).then(
      () => "",
      (e: Error) => e.message,
    );
    expect(await answer).toContain("took longer than 100 ms");
    expect(await gone(proc.pid!, 3_000)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await gone(childPid, 3_000)).toBe(true);
    expect(existsSync(saveFile)).toBe(false);
  });
});
