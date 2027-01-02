import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { HookSet } from "../src/hooks/set.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import * as filesModule from "../src/outside/files.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const reads: string[] = [];
const person = { clientId: "h1", name: "owner", kind: "human" as const, scopes: ["admin"] as const };
let base = "";
const launchers: OutsideLauncher[] = [];
let count = 0;
let restoreHashFile: () => void;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "lma-f7-digest-")));
  const original = filesModule.hashFile;
  const spy = spyOn(filesModule, "hashFile").mockImplementation((path: string, maxBytes?: number, label?: string) => {
    reads.push(path);
    return original(path, maxBytes, label);
  });
  restoreHashFile = () => spy.mockRestore();
});

afterEach(async () => {
  for (const launcher of launchers.splice(0)) await launcher.close();
  reads.length = 0;
});

afterAll(() => {
  restoreHashFile?.();
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function workspace() {
  const root = join(base, `w${++count}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 60_000 });
  launchers.push(launcher);
  return { root, projectRoot, stateDir, approvals, launcher };
}

function writeUser(ws: ReturnType<typeof workspace>, hooks: Record<string, unknown>): void {
  const cfgPath = userConfigPathForState(ws.stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ hooks }), "utf8");
}

function open(ws: ReturnType<typeof workspace>) {
  const set = HookSet.open({
    projectRoot: ws.projectRoot,
    stateDir: ws.stateDir,
    launcher: ws.launcher,
    approvals: ws.approvals,
    trustedFolder: true,
  });
  if (!set) throw new Error("expected HookSet");
  return set;
}

test("look reuses digests for unchanged code and data files and equals the uncached hash", () => {
  const ws = workspace();
  const script = join(ws.root, "ping.js");
  const data = join(ws.root, "data.txt");
  writeFileSync(script, "process.exit(0);\n", "utf8");
  writeFileSync(data, "one\n", "utf8");
  writeUser(ws, { ping: { job: "notify", command: process.execPath, args: [script, data] } });
  const item = readHookConfig({ projectRoot: ws.projectRoot, stateDir: ws.stateDir })!.hooks[0]!.item;
  const uncached = inspectItem(item, { projectRoot: ws.projectRoot });
  ws.approvals.approve(item, uncached, person);

  reads.length = 0;
  const set = open(ws);
  expect(reads.length).toBeGreaterThan(0);
  reads.length = 0;

  const first = set.look("notify");
  expect(first[0]?.state).toBe("approved");
  if (first[0]?.state === "approved") expect(first[0].hash).toBe(uncached.hash);
  expect(reads).toEqual([]);

  reads.length = 0;
  const second = set.look("notify");
  expect(second[0]?.state).toBe("approved");
  expect(reads).toEqual([]);

  writeFileSync(data, "two\n", "utf8");
  reads.length = 0;
  const changed = set.look("notify");
  expect(reads).toEqual([data]);
  expect(changed[0]?.state).toBe("changed");
}, 20_000);

test("a changed code file is noticed by the next look without rereading unchanged data", () => {
  const ws = workspace();
  const script = join(ws.root, "ping.js");
  const data = join(ws.root, "data.txt");
  writeFileSync(script, "process.exit(0);\n", "utf8");
  writeFileSync(data, "one\n", "utf8");
  writeUser(ws, { ping: { job: "notify", command: process.execPath, args: [script, data] } });
  const item = readHookConfig({ projectRoot: ws.projectRoot, stateDir: ws.stateDir })!.hooks[0]!.item;
  ws.approvals.approve(item, inspectItem(item, { projectRoot: ws.projectRoot }), person);

  const set = open(ws);
  expect(set.look("notify")[0]?.state).toBe("approved");
  writeFileSync(script, "process.exit(0);\n// changed\n", "utf8");
  reads.length = 0;
  const changed = set.look("notify");
  expect(reads).toEqual([script]);
  expect(changed[0]?.state).toBe("changed");
}, 20_000);

test("an auto-approve script is read from disk and not taken from the digest cache", () => {
  const ws = workspace();
  const script = join(ws.root, "auto.js");
  writeFileSync(script, "function decide(event) { return true; }\n", "utf8");
  writeUser(ws, { auto: { job: "auto-approve", script } });
  const item = readHookConfig({ projectRoot: ws.projectRoot, stateDir: ws.stateDir })!.hooks[0]!.item;
  ws.approvals.approve(item, inspectItem(item, { projectRoot: ws.projectRoot }), person);

  const set = open(ws);
  const first = set.look("auto-approve");
  expect(first[0]?.state).toBe("approved");
  if (first[0]?.state === "approved") expect(first[0].seen.scriptText).toContain("return true");
  expect(reads).not.toContain(script);

  writeFileSync(script, "function decide(event) { return false; }\n", "utf8");
  const changed = set.look("auto-approve");
  expect(changed[0]?.state).toBe("changed");
}, 20_000);
