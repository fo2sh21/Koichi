import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLspManager,
  type LspLaunchSpec,
  type LspManager,
  type TimerHandle,
} from "../src/index/lsp/manager.ts";
import { serverRow } from "../src/index/lsp/registry.ts";

const temps: string[] = [];
const managers: LspManager[] = [];

function makeTemp(): { root: string; state: string; aux: string } {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-hang-"));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  const aux = join(base, "aux");
  for (const d of [root, state, aux]) mkdirSync(d, { recursive: true });
  return { root, state, aux };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting for condition");
}

class FakeClock {
  nowMs = 1_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  now = (): number => this.nowMs;

  setTimer = (fn: () => void, ms: number): TimerHandle => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.nowMs + Math.max(0, ms), fn });
    return id;
  };

  clearTimer = (handle: TimerHandle): void => {
    this.timers.delete(handle as number);
  };

  advance(ms: number): void {
    this.nowMs += ms;
    const due = [...this.timers.entries()].filter(([, t]) => t.at <= this.nowMs).sort((a, b) => a[1].at - b[1].at);
    for (const [id, timer] of due) {
      if (!this.timers.has(id)) continue;
      this.timers.delete(id);
      timer.fn();
    }
  }
}

const NOISY_HANG_SERVER = `
import { writeFileSync } from "node:fs";
const countFile = process.argv[2];
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\\r\\n\\r\\n");
    if (end < 0) return;
    const match = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, end).toString("latin1"));
    if (!match) return;
    const len = Number(match[1]);
    if (buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString("utf8"));
    buf = buf.subarray(end + 4 + len);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { capabilities: { textDocumentSync: 1, diagnosticProvider: {} } } });
      let n = 0;
      setInterval(() => {
        n++;
        writeFileSync(countFile, String(n), "utf8");
        send({ method: "window/logMessage", params: { type: 3, message: "still alive" } });
      }, 15);
    } else if (msg.method === "shutdown") {
      send({ id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`;

function makeLaunch(stateDir: string, aux: string): { spec: LspLaunchSpec; countFile: string } {
  const script = join(aux, "noisy-hang.mjs");
  const countFile = join(aux, "noise.txt");
  writeFileSync(script, NOISY_HANG_SERVER, "utf8");
  const row = serverRow("tsgo")!;
  return {
    countFile,
    spec: {
      row,
      resolved: { ok: true, file: process.execPath, args: [script, countFile], program: script },
      stateDir,
    },
  };
}

function lastOutputAt(mgr: LspManager): number {
  const entries = [...((mgr as unknown as { entries: Map<string, { lastOutputAt: number }> }).entries).values()];
  return entries[0]?.lastOutputAt ?? -1;
}

function noiseCount(path: string): number {
  return existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
}

afterEach(async () => {
  while (managers.length > 0) await managers.pop()!.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("hung servers that keep printing", () => {
  test("is stopped after five hang windows even while it keeps writing output", async () => {
    const clock = new FakeClock();
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    const missing = join(root, "missing.ts");
    writeFileSync(fileA, "const a = 1;\n", "utf8");
    const { spec, countFile } = makeLaunch(state, aux);
    const mgr = createLspManager({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      beforeTimeoutMs: 30,
      consecutiveTimeoutLimit: 3,
      hangMs: 100,
      backoffMs: () => 20,
    });
    managers.push(mgr);
    mgr.touch({ server: spec, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    await waitFor(() => noiseCount(countFile) > 0);

    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(mgr.status()[0]?.consecutiveTimeouts).toBe(3);

    clock.advance(400);
    await waitFor(() => noiseCount(countFile) > 0 && lastOutputAt(mgr) >= 1_400);
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(mgr.status()[0]?.state).toBe("ready");
    expect(mgr.status()[0]?.restarts).toBe(0);

    clock.advance(200);
    await waitFor(() => lastOutputAt(mgr) >= 1_600);
    expect(await mgr.before({ root, abs: missing })).toBeNull();
    await waitFor(() => mgr.status()[0]?.restarts === 1);
    expect(mgr.status()[0]?.lastError).toBe("stopped answering");
  });
});
