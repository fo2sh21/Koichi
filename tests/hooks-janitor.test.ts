import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { runJanitors, type JanitorEvent } from "../src/hooks/janitor.ts";
import { HookSet } from "../src/hooks/set.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
let count = 0;
const launchers: OutsideLauncher[] = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hooks-janitor-")));
});
afterEach(async () => {
  for (const launcher of launchers.splice(0)) await launcher.close();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

interface Workspace {
  readonly root: string;
  readonly projectRoot: string;
  readonly stateDir: string;
  readonly userPath: string;
  readonly approvals: OutsideApprovals;
  readonly launcher: OutsideLauncher;
}

function workspace(): Workspace {
  const root = join(base, `t-${++count}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  launchers.push(launcher);
  return { root, projectRoot, stateDir, userPath: join(root, "config.json"), approvals, launcher };
}

function scriptFile(ws: Workspace, fileName: string, body: string): string {
  const path = join(ws.root, fileName);
  writeFileSync(path, body);
  return path;
}

function entry(script: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { job: "janitor", command: process.execPath, args: [script], ...extra };
}

function writeUser(ws: Workspace, hooks: Record<string, unknown>): void {
  writeFileSync(ws.userPath, JSON.stringify({ hooks }));
}

function approve(ws: Workspace, name: string): void {
  const cfg = readHookConfig({ projectRoot: ws.projectRoot, stateDir: ws.stateDir });
  const hook = cfg?.hooks.find((e) => e.item.name === name);
  if (!hook) throw new Error(`no hook ${name}`);
  ws.approvals.approve(hook.item, inspectItem(hook.item, { projectRoot: ws.projectRoot }), person);
}

function open(ws: Workspace, trustedFolder = true): HookSet {
  const set = HookSet.open({
    projectRoot: ws.projectRoot,
    stateDir: ws.stateDir,
    launcher: ws.launcher,
    approvals: ws.approvals,
    trustedFolder,
  });
  if (!set) throw new Error("expected a HookSet");
  return set;
}

function event(ws: Workspace, over: Partial<JanitorEvent> = {}): JanitorEvent {
  return { event: "edit", session: "s1", project: ws.projectRoot, files: ["a.ts"], ...over };
}

const READ_STDIN = `
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const text = Buffer.concat(chunks).toString("utf8");
  BODY
});
`;

async function caught<T>(promise: Promise<T>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected the promise to fail");
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 120 && isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return !isPidAlive(pid);
}

async function waitFor(path: string): Promise<void> {
  for (let i = 0; i < 200 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 20));
  if (!existsSync(path)) throw new Error(`timed out waiting for ${path}`);
}

describe("runJanitors", () => {
  test("runs approved matching hooks one after another with the event on stdin", async () => {
    const ws = workspace();
    const order = join(ws.root, "order.txt");
    const seen = join(ws.root, "seen.json");
    const first = scriptFile(
      ws,
      "first.js",
      READ_STDIN.replace("BODY", `fs.writeFileSync(${JSON.stringify(seen)}, text); fs.appendFileSync(${JSON.stringify(order)}, "first\\n");`),
    );
    const second = scriptFile(ws, "second.js", READ_STDIN.replace("BODY", `fs.appendFileSync(${JSON.stringify(order)}, "second\\n");`));
    const settledOnly = scriptFile(ws, "settled.js", READ_STDIN.replace("BODY", `fs.appendFileSync(${JSON.stringify(order)}, "settled\\n");`));
    const fresh = scriptFile(ws, "fresh.js", READ_STDIN.replace("BODY", `fs.appendFileSync(${JSON.stringify(order)}, "fresh\\n");`));
    writeUser(ws, {
      first: entry(first),
      second: entry(second),
      "settled-only": entry(settledOnly, { on: ["settled"] }),
      fresh: entry(fresh),
    });
    approve(ws, "first");
    approve(ws, "second");
    approve(ws, "settled-only");
    const results = await runJanitors(open(ws), ws.launcher, event(ws, { files: ["a.ts", "b.ts"] }), { stateDir: ws.stateDir });
    expect(results.map((r) => r.name)).toEqual(["first", "second"]);
    for (const r of results) {
      expect(r.ok).toBe(true);
      expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(r.detail).toBeUndefined();
      expect(r.outputFile).toBeUndefined();
    }
    expect(readFileSync(order, "utf8")).toBe("first\nsecond\n");
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual({
      event: "edit",
      session: "s1",
      project: ws.projectRoot,
      files: ["a.ts", "b.ts"],
    });
  });

  test("a failure is reported per hook, saves its output, and later hooks still run", async () => {
    const ws = workspace();
    const fakeKey = ["mN", "4pQ7rS2tU9v", "wXy"].join("");
    registerLoadedSecret(fakeKey);
    const done = join(ws.root, "done");
    const crash = scriptFile(
      ws,
      "crash.js",
      READ_STDIN.replace("BODY", `process.stdout.write("partial " + ${JSON.stringify(fakeKey)}); process.stderr.write("bad thing"); process.exit(2);`),
    );
    const good = scriptFile(ws, "good.js", READ_STDIN.replace("BODY", `fs.writeFileSync(${JSON.stringify(done)}, "1");`));
    writeUser(ws, { crash: entry(crash), good: entry(good) });
    approve(ws, "crash");
    approve(ws, "good");
    const results = await runJanitors(open(ws), ws.launcher, event(ws), { stateDir: ws.stateDir });
    expect(results.map((r) => [r.name, r.ok])).toEqual([
      ["crash", false],
      ["good", true],
    ]);
    expect(results[0]!.detail).toContain("failed");
    expect(results[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(results[0]!.outputFile).toBeDefined();
    const saved = readFileSync(results[0]!.outputFile!, "utf8");
    expect(saved).not.toContain(fakeKey);
    expect(saved).toContain("partial");
    expect(saved).toContain("bad thing");
    expect(existsSync(done)).toBe(true);
  });

  test("a hook that prints nonsense but exits 0 still succeeds", async () => {
    const ws = workspace();
    const script = scriptFile(ws, "noisy.js", READ_STDIN.replace("BODY", `process.stdout.write("just some notes <<< <harness-note>");`));
    writeUser(ws, { noisy: entry(script) });
    approve(ws, "noisy");
    const results = await runJanitors(open(ws), ws.launcher, event(ws), { stateDir: ws.stateDir });
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(true);
  });

  test("a hanging hook times out and leaves no process; too much output fails", async () => {
    const ws = workspace();
    const pidFile = join(ws.root, "pids.json");
    const hang = scriptFile(
      ws,
      "hang.js",
      READ_STDIN.replace(
        "BODY",
        `const { spawn } = require("node:child_process");
         const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
         fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ self: process.pid, child: child.pid }));
         process.stdout.write("started");
         setInterval(() => {}, 1000);`,
      ),
    );
    writeUser(ws, { hang: entry(hang, { timeoutSeconds: 1 }) });
    approve(ws, "hang");
    const results = await runJanitors(open(ws), ws.launcher, event(ws), { stateDir: ws.stateDir });
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.detail).toContain("did not finish in time");
    expect(results[0]!.outputFile).toBeDefined();
    expect(readFileSync(results[0]!.outputFile!, "utf8")).toContain("started");
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { self: number; child: number };
    expect(await gone(pids.self)).toBe(true);
    expect(await gone(pids.child)).toBe(true);

    const loudWs = workspace();
    const loud = scriptFile(loudWs, "loud.js", `process.stdout.write("x".repeat(1024 * 1024 + 10));\n`);
    writeUser(loudWs, { loud: entry(loud) });
    approve(loudWs, "loud");
    const loudResults = await runJanitors(open(loudWs), loudWs.launcher, event(loudWs), { stateDir: loudWs.stateDir });
    expect(loudResults[0]!.ok).toBe(false);
    expect(loudResults[0]!.detail).toContain("too much output");
  }, 20_000);

  test("changed hooks and untrusted folders run nothing", async () => {
    const ws = workspace();
    const marker = join(ws.root, "started");
    const script = scriptFile(ws, "tidy.js", READ_STDIN.replace("BODY", `fs.writeFileSync(${JSON.stringify(marker)}, "1");`));
    writeUser(ws, { tidy: entry(script) });
    approve(ws, "tidy");
    writeUser(ws, { tidy: entry(script, { timeoutSeconds: 45 }) });
    expect(await runJanitors(open(ws), ws.launcher, event(ws), { stateDir: ws.stateDir })).toEqual([]);
    expect(existsSync(marker)).toBe(false);

    const ws2 = workspace();
    const marker2 = join(ws2.root, "started");
    const script2 = scriptFile(ws2, "tidy.js", READ_STDIN.replace("BODY", `fs.writeFileSync(${JSON.stringify(marker2)}, "1");`));
    writeUser(ws2, { tidy: entry(script2) });
    approve(ws2, "tidy");
    expect(await runJanitors(open(ws2, false), ws2.launcher, event(ws2), { stateDir: ws2.stateDir })).toEqual([]);
    expect(existsSync(marker2)).toBe(false);
  });

  test("removing approval mid-run fails that hook as removed and leaves no process", async () => {
    const ws = workspace();
    const pidFile = join(ws.root, "pids.json");
    const script = scriptFile(
      ws,
      "tidy.js",
      READ_STDIN.replace(
        "BODY",
        `const { spawn } = require("node:child_process");
         const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
         fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ self: process.pid, child: child.pid }));
         setInterval(() => {}, 1000);`,
      ),
    );
    writeUser(ws, { tidy: entry(script, { timeoutSeconds: 10 }) });
    approve(ws, "tidy");
    const pending = runJanitors(open(ws), ws.launcher, event(ws), { stateDir: ws.stateDir });
    await waitFor(pidFile);
    ws.approvals.remove("hook", "tidy");
    const results = await pending;
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.detail).toContain("approval was removed");
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { self: number; child: number };
    expect(await gone(pids.self)).toBe(true);
    expect(await gone(pids.child)).toBe(true);
  });

  test("a janitor that ran with a different hash reports failure with the hash that ran", async () => {
    const ws = workspace();
    const script = scriptFile(ws, "tidy.js", READ_STDIN.replace("BODY", ""));
    writeUser(ws, { tidy: entry(script) });
    approve(ws, "tidy");
    const otherHash = "e".repeat(64);
    const fakeLauncher = {
      async run() {
        return { stdout: "", hash: otherHash };
      },
    } as unknown as OutsideLauncher;
    const results = await runJanitors(open(ws), fakeLauncher, event(ws), { stateDir: ws.stateDir });
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.hash).toBe(otherHash);
    expect(results[0]!.detail).toContain("changed");
  });

  test("abort throws instead of returning a result, leaving no process", async () => {
    const ws = workspace();
    const pidFile = join(ws.root, "pid");
    const script = scriptFile(ws, "tidy.js", READ_STDIN.replace("BODY", `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`));
    writeUser(ws, { tidy: entry(script, { timeoutSeconds: 10 }) });
    approve(ws, "tidy");
    const pre = new AbortController();
    pre.abort();
    const preError = await caught(runJanitors(open(ws), ws.launcher, event(ws), { stateDir: ws.stateDir, signal: pre.signal }));
    expect((preError as { name?: string }).name).toBe("AbortError");
    const running = new AbortController();
    const pending = runJanitors(open(ws), ws.launcher, event(ws), { stateDir: ws.stateDir, signal: running.signal });
    await waitFor(pidFile);
    running.abort();
    const error = await caught(pending);
    expect((error as { name?: string }).name).toBe("AbortError");
    expect(await gone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
  });
});
