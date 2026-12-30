import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { notifyWaitLimitMs, sendNotify, type NotifyEvent } from "../src/hooks/notify.ts";
import { HOOK_MAX_TIMEOUT_MS } from "../src/hooks/types.ts";
import { HookSet } from "../src/hooks/set.ts";
import { sendCliNotify } from "../src/runtime/hooks-home.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
let count = 0;
const launchers: OutsideLauncher[] = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hooks-notify-")));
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
  return { job: "notify", command: process.execPath, args: [script], ...extra };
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

function open(ws: Workspace): HookSet {
  const set = HookSet.open({
    projectRoot: ws.projectRoot,
    stateDir: ws.stateDir,
    launcher: ws.launcher,
    approvals: ws.approvals,
    trustedFolder: true,
  });
  if (!set) throw new Error("expected a HookSet");
  return set;
}

function event(ws: Workspace, over: Partial<NotifyEvent> = {}): NotifyEvent {
  return { event: "settled", session: "s1", project: ws.projectRoot, status: "completed", title: "done", ...over };
}

const WRITE_INPUT = `
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const text = Buffer.concat(chunks).toString("utf8");
  BODY
});
`;

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 120 && isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return !isPidAlive(pid);
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  for (let i = 0; i < ms / 20 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  if (!check()) throw new Error("timed out waiting");
}

describe("sendNotify", () => {
  test("sends the event to matching approved hooks with a scrubbed, capped title", async () => {
    const ws = workspace();
    const fakeKey = ["qW", "8zXcV2bN7m", "kLp"].join("");
    registerLoadedSecret(fakeKey);
    const gotA = join(ws.root, "a.json");
    const gotB = join(ws.root, "b.json");
    const notForFailed = join(ws.root, "failed.json");
    const notNew = join(ws.root, "new.json");
    const a = scriptFile(ws, "a.js", WRITE_INPUT.replace("BODY", `fs.writeFileSync(${JSON.stringify(gotA)}, text);`));
    const b = scriptFile(ws, "b.js", WRITE_INPUT.replace("BODY", `fs.writeFileSync(${JSON.stringify(gotB)}, text);`));
    const c = scriptFile(ws, "c.js", WRITE_INPUT.replace("BODY", `fs.writeFileSync(${JSON.stringify(notForFailed)}, text);`));
    const d = scriptFile(ws, "d.js", WRITE_INPUT.replace("BODY", `fs.writeFileSync(${JSON.stringify(notNew)}, text);`));
    writeUser(ws, {
      a: entry(a),
      b: entry(b, { on: ["settled"] }),
      c: entry(c, { on: ["failed"] }),
      d: entry(d),
    });
    approve(ws, "a");
    approve(ws, "b");
    approve(ws, "c");
    const warnings: string[] = [];
    const title = `${fakeKey} \u001b[31mred\nline\u202e ${"t".repeat(320)}`;
    await sendNotify(open(ws), ws.launcher, event(ws, { title }), { warn: (w) => warnings.push(w) });
    expect(warnings).toEqual([]);
    for (const file of [gotA, gotB]) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      expect(parsed["event"]).toBe("settled");
      expect(parsed["session"]).toBe("s1");
      expect(parsed["project"]).toBe(ws.projectRoot);
      expect(parsed["status"]).toBe("completed");
      const savedTitle = String(parsed["title"]);
      expect(savedTitle.length).toBeLessThanOrEqual(200);
      expect(savedTitle).not.toContain(fakeKey);
      expect(savedTitle).not.toContain("\n");
      expect(savedTitle).not.toContain("\u001b");
      expect(savedTitle).not.toContain("\u202e");
      expect(savedTitle).toContain("[REDACTED:VALUE]");
    }
    expect(existsSync(notForFailed)).toBe(false);
    expect(existsSync(notNew)).toBe(false);
  });

  test("hides a known key split by zero-width characters in the title", async () => {
    const ws = workspace();
    const fakeKey = ["pL", "6kJ3hG9fD2", "sA4w"].join("");
    registerLoadedSecret(fakeKey);
    const got = join(ws.root, "title.json");
    const script = scriptFile(ws, "a.js", WRITE_INPUT.replace("BODY", `fs.writeFileSync(${JSON.stringify(got)}, text);`));
    writeUser(ws, { a: entry(script) });
    approve(ws, "a");
    const split = `${fakeKey.slice(0, 5)}\u200b${fakeKey.slice(5)}`;
    await sendNotify(open(ws), ws.launcher, event(ws, { title: `done ${split} now` }));
    const parsed = JSON.parse(readFileSync(got, "utf8")) as { title: string };
    expect(parsed.title).not.toContain(fakeKey);
    expect(parsed.title).not.toContain(fakeKey.slice(0, 5));
    expect(parsed.title).not.toContain("\u200b");
    expect(parsed.title).toContain("[REDACTED:VALUE]");
  });

  test("changed notify hooks are not run", async () => {
    const ws = workspace();
    const started = join(ws.root, "started");
    const script = scriptFile(ws, "ping.js", WRITE_INPUT.replace("BODY", `fs.writeFileSync(${JSON.stringify(started)}, "1");`));
    writeUser(ws, { ping: entry(script) });
    approve(ws, "ping");
    writeUser(ws, { ping: entry(script, { timeoutSeconds: 11 }) });
    const warnings: string[] = [];
    await sendNotify(open(ws), ws.launcher, event(ws), { warn: (w) => warnings.push(w) });
    expect(warnings).toEqual([]);
    expect(existsSync(started)).toBe(false);
  });

  test("runs at most four hooks at a time", async () => {
    const ws = workspace();
    const release = join(ws.root, "release");
    const hooks: Record<string, unknown> = {};
    for (let i = 1; i <= 6; i++) {
      const start = join(ws.root, `start-${i}`);
      const script = scriptFile(
        ws,
        `hook-${i}.js`,
        WRITE_INPUT.replace(
          "BODY",
          `fs.writeFileSync(${JSON.stringify(start)}, "1");
           const timer = setInterval(() => {
             if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.exit(0); }
           }, 10);`,
        ),
      );
      hooks[`h${i}`] = entry(script, { timeoutSeconds: 10 });
    }
    writeUser(ws, hooks);
    for (let i = 1; i <= 6; i++) approve(ws, `h${i}`);
    const warnings: string[] = [];
    const pending = sendNotify(open(ws), ws.launcher, event(ws), { warn: (w) => warnings.push(w) });
    await waitFor(() => [1, 2, 3, 4].every((i) => existsSync(join(ws.root, `start-${i}`))));
    await new Promise((r) => setTimeout(r, 200));
    const started = [1, 2, 3, 4, 5, 6].filter((i) => existsSync(join(ws.root, `start-${i}`)));
    expect(started).toHaveLength(4);
    writeFileSync(release, "go");
    await pending;
    expect(warnings).toEqual([]);
    for (let i = 1; i <= 6; i++) expect(existsSync(join(ws.root, `start-${i}`))).toBe(true);
  });

  test("failures come back through warn and never reject", async () => {
    const ws = workspace();
    const done = join(ws.root, "done");
    const crash = scriptFile(ws, "crash.js", WRITE_INPUT.replace("BODY", `process.exit(2);`));
    const hang = scriptFile(ws, "hang.js", WRITE_INPUT.replace("BODY", `setInterval(() => {}, 1000);`));
    const good = scriptFile(
      ws,
      "good.js",
      WRITE_INPUT.replace("BODY", `process.stdout.write("nonsense { not json"); fs.writeFileSync(${JSON.stringify(done)}, "1");`),
    );
    writeUser(ws, { crash: entry(crash), hang: entry(hang, { timeoutSeconds: 1 }), good: entry(good) });
    for (const name of ["crash", "hang", "good"]) approve(ws, name);
    const warnings: string[] = [];
    await sendNotify(open(ws), ws.launcher, event(ws), { warn: (w) => warnings.push(w) });
    expect(warnings).toHaveLength(2);
    expect(warnings.some((w) => w.includes("crash"))).toBe(true);
    expect(warnings.some((w) => w.includes("hang"))).toBe(true);
    expect(warnings.every((w) => w.includes("failed"))).toBe(true);
    expect(existsSync(done)).toBe(true);
  }, 15_000);

  test("a set lookup error and a throwing warn callback are swallowed", async () => {
    const ws = workspace();
    const messages: string[] = [];
    const brokenSet = {
      look() {
        throw new Error("boom");
      },
    } as unknown as HookSet;
    await sendNotify(brokenSet, ws.launcher, event(ws), {
      warn: (text) => {
        messages.push(text);
        throw new Error("warn failed");
      },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("boom");
  });

  test("removing approval mid-run stops the hook, warns, and leaves no process", async () => {
    const ws = workspace();
    const pidFile = join(ws.root, "pids.json");
    const script = scriptFile(
      ws,
      "ping.js",
      WRITE_INPUT.replace(
        "BODY",
        `const { spawn } = require("node:child_process");
         const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
         fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ self: process.pid, child: child.pid }));
         setInterval(() => {}, 1000);`,
      ),
    );
    writeUser(ws, { ping: entry(script, { timeoutSeconds: 10 }) });
    approve(ws, "ping");
    const warnings: string[] = [];
    const pending = sendNotify(open(ws), ws.launcher, event(ws), { warn: (w) => warnings.push(w) });
    await waitFor(() => existsSync(pidFile));
    ws.approvals.remove("hook", "ping");
    await pending;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ping");
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { self: number; child: number };
    expect(await gone(pids.self)).toBe(true);
    expect(await gone(pids.child)).toBe(true);
  });

  test("an aborted signal resolves quietly without starting hooks or leaving a process", async () => {
    const ws = workspace();
    const started = join(ws.root, "started");
    const pidFile = join(ws.root, "pid");
    const plain = scriptFile(ws, "plain.js", WRITE_INPUT.replace("BODY", `fs.writeFileSync(${JSON.stringify(started)}, "1");`));
    writeUser(ws, { ping: entry(plain) });
    approve(ws, "ping");
    const pre = new AbortController();
    pre.abort();
    const warnings: string[] = [];
    await sendNotify(open(ws), ws.launcher, event(ws), { warn: (w) => warnings.push(w), signal: pre.signal });
    expect(warnings).toEqual([]);
    expect(existsSync(started)).toBe(false);

    const slow = scriptFile(
      ws,
      "slow.js",
      WRITE_INPUT.replace("BODY", `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`),
    );
    writeUser(ws, { ping: entry(slow, { timeoutSeconds: 10 }) });
    approve(ws, "ping");
    const running = new AbortController();
    const pending = sendNotify(open(ws), ws.launcher, event(ws), { warn: (w) => warnings.push(w), signal: running.signal });
    await waitFor(() => existsSync(pidFile));
    running.abort();
    await pending;
    expect(warnings).toEqual([]);
    expect(await gone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
  });

  test("notifyWaitLimitMs covers queued waves of four and caps at HOOK_MAX_TIMEOUT_MS + 500", () => {
    expect(notifyWaitLimitMs([])).toBe(0);
    expect(notifyWaitLimitMs([2_000])).toBe(2_500);
    expect(notifyWaitLimitMs([2_000, 2_000, 2_000, 2_000])).toBe(2_500);
    expect(notifyWaitLimitMs(Array.from({ length: 9 }, () => 2_000))).toBe(6_500);
    expect(notifyWaitLimitMs(Array.from({ length: 5 }, () => 60_000))).toBe(HOOK_MAX_TIMEOUT_MS + 500);
  });

  test("sendCliNotify waits through all queued waves of four within the wave cap", async () => {
    const ws = workspace();
    const hooks: Record<string, unknown> = {};
    const script = scriptFile(ws, "wave.js", "process.exit(0);\n");
    for (let i = 1; i <= 9; i++) {
      hooks[`w${i}`] = entry(script, { timeoutSeconds: 1 });
    }
    writeUser(ws, hooks);
    for (let i = 1; i <= 9; i++) approve(ws, `w${i}`);
    const completed: string[] = [];
    const inspectCache = new Map<string, ReturnType<typeof inspectItem>>();
    const fakeLauncher = {
      inspectNow(item: Parameters<typeof inspectItem>[0], projectRoot: string) {
        let cached = inspectCache.get(item.name);
        if (!cached) {
          cached = ws.launcher.inspectNow(item, projectRoot);
          inspectCache.set(item.name, cached);
        }
        return cached;
      },
      async run(item: { name: string }) {
        await new Promise((r) => setTimeout(r, 650));
        completed.push(item.name);
        return { hash: "ok", stdout: "", stderr: "", exitCode: 0 };
      },
    } as unknown as OutsideLauncher;
    const fakeSet = HookSet.open({
      projectRoot: ws.projectRoot,
      stateDir: ws.stateDir,
      launcher: fakeLauncher,
      approvals: ws.approvals,
      trustedFolder: true,
    })!;
    await sendCliNotify({ set: fakeSet, launcher: fakeLauncher, trustedFolder: true }, event(ws));
    expect(completed).toHaveLength(9);
  }, 15_000);
});
