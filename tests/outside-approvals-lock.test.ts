import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHostBootIdentity, PROCESS_START_TOKEN } from "../src/core/state-dir.ts";
import { OutsideApprovals, outsideApprovalsPath, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
const approvalsUrl = new URL("../src/outside/approvals.ts", import.meta.url).href;
const inspectUrl = new URL("../src/outside/inspect.ts", import.meta.url).href;
const itemUrl = new URL("../src/outside/item.ts", import.meta.url).href;

let base: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "outside-approvals-lock-"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function item(name: string, args: string[]) {
  return outsideItem("mcp-server", name, { command: "node", args }, { layer: "user", definedIn: "config.json" });
}

function approveOne(store: OutsideApprovals, name: string, args: string[]): void {
  const one = item(name, args);
  store.approve(one, inspectItem(one, { projectRoot: base }), person);
}

function workerScript(): string {
  return `
import { existsSync, writeFileSync } from "node:fs";
const [stateDir, prefix, goFile, readyFile] = process.argv.slice(2);
const { OutsideApprovals } = await import(${JSON.stringify(approvalsUrl)});
const { inspectItem } = await import(${JSON.stringify(inspectUrl)});
const { outsideItem } = await import(${JSON.stringify(itemUrl)});
const store = new OutsideApprovals(stateDir);
const person = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
const items = Array.from({ length: 40 }, (_, i) => {
  const one = outsideItem("mcp-server", prefix + "-" + i, { command: "node", args: [String(i)] }, { layer: "user", definedIn: "config.json" });
  return [one, inspectItem(one, { projectRoot: stateDir })];
});
writeFileSync(readyFile, "1");
while (!existsSync(goFile)) {}
for (const [one, seen] of items) store.approve(one, seen, person);
`;
}

function runWorker(script: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args]);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

describe("outside approvals lock", () => {
  test("two processes approving at the same time keep all 80 approvals", async () => {
    const dir = join(base, "race-approve");
    mkdirSync(dir, { recursive: true });
    const script = join(base, "worker-approve.ts");
    writeFileSync(script, workerScript());
    const goFile = join(base, "go-approve");
    const readyA = join(base, "ready-a");
    const readyB = join(base, "ready-b");
    const p1 = runWorker(script, [dir, "a", goFile, readyA]);
    const p2 = runWorker(script, [dir, "b", goFile, readyB]);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (!existsSync(readyA) || !existsSync(readyB))) await Bun.sleep(5);
    writeFileSync(goFile, "1");
    expect(await Promise.all([p1, p2])).toEqual([0, 0]);
    expect(new OutsideApprovals(dir).list().length).toBe(80);
  });

  test("an approval removed while another process approves never comes back", async () => {
    const dir = join(base, "race-remove");
    mkdirSync(dir, { recursive: true });
    const store = new OutsideApprovals(dir);
    approveOne(store, "docs", []);
    const script = join(base, "worker-remove.ts");
    writeFileSync(script, workerScript());
    const goFile = join(base, "go-remove");
    const readyFile = join(base, "ready-remove");
    const worker = runWorker(script, [dir, "w", goFile, readyFile]);
    let exited = false;
    void worker.then(() => (exited = true));
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !existsSync(readyFile)) await Bun.sleep(5);
    writeFileSync(goFile, "1");
    let removedOnce = false;
    while (!exited) {
      if (store.remove("mcp-server", "docs") > 0) removedOnce = true;
      if (removedOnce) expect(store.list().some((a) => a.name === "docs")).toBe(false);
      await Bun.sleep(1);
    }
    expect(await worker).toBe(0);
    expect(removedOnce).toBe(true);
    expect(store.list().some((a) => a.name === "docs")).toBe(false);
  });

  test("a lock held by a live process is never broken and ends in a clear error", () => {
    const dir = join(base, "live-lock");
    mkdirSync(dir, { recursive: true });
    const path = outsideApprovalsPath(dir);
    writeFileSync(path, JSON.stringify({ version: 1, approvals: [] }));
    const { bootId, bootEpochMs } = getHostBootIdentity();
    writeFileSync(
      join(dir, "outside-approvals.lock"),
      JSON.stringify({ pid: process.pid, bootId, bootEpochMs, processStartToken: PROCESS_START_TOKEN, createdAtMs: Date.now() }),
    );
    const store = new OutsideApprovals(dir);
    expect(() => approveOne(store, "docs", [])).toThrow("locked by another Koichi process");
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ version: 1, approvals: [] }));
  }, 10_000);

  test("a lock left by a dead process is recovered", () => {
    const dir = join(base, "stale-lock");
    mkdirSync(dir, { recursive: true });
    const { bootId, bootEpochMs } = getHostBootIdentity();
    writeFileSync(
      join(dir, "outside-approvals.lock"),
      JSON.stringify({ pid: 2_000_000_000, bootId, bootEpochMs, processStartToken: "dead", createdAtMs: Date.now() }),
    );
    const store = new OutsideApprovals(dir);
    approveOne(store, "docs", []);
    expect(store.list().map((a) => a.name)).toEqual(["docs"]);
  });
});
