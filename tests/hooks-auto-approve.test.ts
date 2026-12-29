import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { askAutoApprove } from "../src/hooks/auto-approve.ts";
import { HookSet } from "../src/hooks/set.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
let count = 0;
const launchers: OutsideLauncher[] = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hooks-auto-approve-")));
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

function writeUser(ws: Workspace, hooks: Record<string, unknown>): void {
  writeFileSync(ws.userPath, JSON.stringify({ hooks }));
}

function approve(ws: Workspace, name: string): string {
  const cfg = readHookConfig({ projectRoot: ws.projectRoot, stateDir: ws.stateDir });
  const hook = cfg?.hooks.find((e) => e.item.name === name);
  if (!hook) throw new Error(`no hook ${name}`);
  const seen = inspectItem(hook.item, { projectRoot: ws.projectRoot });
  ws.approvals.approve(hook.item, seen, person);
  return seen.hash;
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

const event = { tool: "write_file", args: { path: "a.ts", content: "x" }, path: "a.ts" };

describe("askAutoApprove", () => {
  test("runs approved scripts in config order and returns the first yes", async () => {
    const ws = workspace();
    const a = scriptFile(ws, "a.js", "function decide(event) { return false; }\n");
    const b = scriptFile(ws, "b.js", "function decide(event) { return event.tool === 'write_file' && event.args.path === 'a.ts'; }\n");
    writeUser(ws, { a: { job: "auto-approve", script: a }, b: { job: "auto-approve", script: b } });
    approve(ws, "a");
    const hashB = approve(ws, "b");
    expect(await askAutoApprove(open(ws), event)).toEqual({ name: "b", hash: hashB });
    expect(await askAutoApprove(open(ws), { ...event, args: { path: "other.ts" } })).toBeNull();

    const aYes = scriptFile(ws, "a.js", "function decide(event) { return true; }\n");
    expect(aYes).toBe(a);
    approve(ws, "a");
    const gotA = await askAutoApprove(open(ws), event);
    expect(gotA?.name).toBe("a");
  });

  test("accepts an export function and filters by the tools list", async () => {
    const ws = workspace();
    const exported = scriptFile(ws, "exported.js", "export function decide(event) { return true; }\n");
    writeUser(ws, { exported: { job: "auto-approve", script: exported, tools: ["write_file"] } });
    const hash = approve(ws, "exported");
    expect(await askAutoApprove(open(ws), event)).toEqual({ name: "exported", hash });
    expect(await askAutoApprove(open(ws), { ...event, tool: "run_cmd" })).toBeNull();
  });

  test("passes the event as JSON data, including U+2028 and an own __proto__ key", async () => {
    const ws = workspace();
    const script = scriptFile(
      ws,
      "data.js",
      `function decide(event) {
        return Object.prototype.hasOwnProperty.call(event, "__proto__")
          && event.__proto__.polluted === true
          && event.text === "a\\u2028b\\u2029c"
          && ({}).polluted === undefined;
      }\n`,
    );
    writeUser(ws, { data: { job: "auto-approve", script } });
    const hash = approve(ws, "data");
    const payload = JSON.parse('{"tool":"write_file","__proto__":{"polluted":true},"text":"a\\u2028b\\u2029c"}');
    expect(await askAutoApprove(open(ws), payload)).toEqual({ name: "data", hash });
  });

  test("only the boolean true is a yes", async () => {
    const ws = workspace();
    const scriptPath = join(ws.root, "decide.js");
    writeUser(ws, { decider: { job: "auto-approve", script: scriptPath } });
    const cases = [
      'function decide(event) { return "true"; }',
      "function decide(event) { return 1; }",
      "async function decide(event) { return true; }",
      "function decide(event) { return Promise.resolve(true); }",
      'function decide(event) { console.log("true"); text("true"); }',
      "function decide(event) { return { valueOf: () => true }; }",
      "function decide(event) { return new Boolean(true); }",
      "function decide(event) { return false; }",
      "return true;",
      "function decide(event) { return true; }\nreturn true;",
      'function decide(event) { throw new Error("no"); }',
      "function decide(event) { syntax error here",
      "exit();\nfunction decide(event) { return true; }",
    ];
    for (const body of cases) {
      writeFileSync(scriptPath, body);
      approve(ws, "decider");
      expect(await askAutoApprove(open(ws), event)).toBeNull();
    }
    writeFileSync(scriptPath, "function decide(event) { return true; }");
    const hash = approve(ws, "decider");
    expect(await askAutoApprove(open(ws), event)).toEqual({ name: "decider", hash });
  }, 30_000);

  test("a hanging script times out as no answer", async () => {
    const ws = workspace();
    const script = scriptFile(ws, "hang.js", "function decide(event) { while (true) {} }\n");
    writeUser(ws, { hang: { job: "auto-approve", script } });
    approve(ws, "hang");
    const started = Date.now();
    expect(await askAutoApprove(open(ws), event)).toBeNull();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1800);
    expect(elapsed).toBeLessThan(6000);
  }, 10_000);

  test("new, changed and removed auto-approve hooks do not answer", async () => {
    const ws = workspace();
    const script = scriptFile(ws, "auto.js", "function decide(event) { return true; }\n");
    writeUser(ws, { auto: { job: "auto-approve", script } });
    expect(await askAutoApprove(open(ws), event)).toBeNull();

    approve(ws, "auto");
    writeFileSync(script, "function decide(event) { return true; }\n// changed\n");
    expect(await askAutoApprove(open(ws), event)).toBeNull();
  });

  test("approval removed mid-run results in no answer", async () => {
    const ws = workspace();
    const script = scriptFile(
      ws,
      "slow.js",
      "function decide(event) { const start = Date.now(); while (Date.now() - start < 700) {} return true; }\n",
    );
    writeUser(ws, { slow: { job: "auto-approve", script } });
    approve(ws, "slow");
    const pending = askAutoApprove(open(ws), event);
    await new Promise((r) => setTimeout(r, 100));
    ws.approvals.remove("hook", "slow");
    expect(await pending).toBeNull();
  }, 10_000);

  test("an aborted signal returns null before and during a run", async () => {
    const ws = workspace();
    const script = scriptFile(ws, "hang.js", "function decide(event) { while (true) {} }\n");
    writeUser(ws, { hang: { job: "auto-approve", script } });
    approve(ws, "hang");
    const pre = new AbortController();
    pre.abort();
    expect(await askAutoApprove(open(ws), event, pre.signal)).toBeNull();

    const running = new AbortController();
    const pending = askAutoApprove(open(ws), event, running.signal);
    const started = Date.now();
    await new Promise((r) => setTimeout(r, 100));
    running.abort();
    expect(await pending).toBeNull();
    expect(Date.now() - started).toBeLessThan(1500);
  }, 10_000);
});
