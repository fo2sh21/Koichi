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

function serverSource(mode: "progress" | "log" | "progress-then-log"): string {
  return `
import { writeFileSync } from "node:fs";
const MODE = ${JSON.stringify(mode)};
const totalFile = process.argv[2];
const progressFile = process.argv[3];
let buf = Buffer.alloc(0);
let total = 0;
let progressCount = 0;
function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
function tick() {
  total++;
  writeFileSync(totalFile, String(total), "utf8");
  if (MODE === "progress" || (MODE === "progress-then-log" && progressCount < 4)) {
    progressCount++;
    writeFileSync(progressFile, String(progressCount), "utf8");
    send({ method: "$/progress", params: { token: "index", value: { kind: "report" } } });
  } else {
    send({ method: "window/logMessage", params: { type: 3, message: "busy" } });
  }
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
      setInterval(tick, 15);
    } else if (msg.method === "shutdown") {
      send({ id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`;
}

function makeTemp(): { root: string; state: string; aux: string } {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-progress-"));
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
  if (!predicate()) throw new Error("timed out waiting for condition");
}

function countOf(path: string): number {
  return existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
}

function entryTimes(mgr: LspManager): { lastOutputAt: number; lastProgressAt: number | null } {
  const entries = [
    ...(mgr as unknown as { entries: Map<string, { lastOutputAt: number; lastProgressAt?: number | null }> }).entries.values(),
  ];
  const entry = entries[0];
  return {
    lastOutputAt: entry?.lastOutputAt ?? -1,
    lastProgressAt: entry?.lastProgressAt ?? null,
  };
}

function makeEnv(mode: "progress" | "log" | "progress-then-log") {
  const { root, state, aux } = makeTemp();
  const file = join(root, "a.ts");
  writeFileSync(file, "export const a = 1;\n", "utf8");
  const totalFile = join(aux, "total.txt");
  const progressFile = join(aux, "progress.txt");
  const script = join(aux, "server.mjs");
  writeFileSync(script, serverSource(mode), "utf8");
  const clock = new FakeClock();
  const mgr = createLspManager({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    beforeTimeoutMs: 30,
    consecutiveTimeoutLimit: 3,
    hangMs: 100,
    backoffMs: () => 5000,
  });
  managers.push(mgr);
  const spec: LspLaunchSpec = {
    row: serverRow("tsgo")!,
    resolved: { ok: true, file: process.execPath, args: [script, totalFile, progressFile], program: script },
    stateDir: state,
  };
  return { root, state, file, totalFile, progressFile, clock, mgr, spec };
}

afterEach(async () => {
  while (managers.length > 0) await managers.pop()!.close().catch(() => undefined);
  while (temps.length > 0) {
    try {
      rmSync(temps.pop()!, { recursive: true, force: true });
    } catch {}
  }
});

describe("hung servers that report $/progress", () => {
  test("progress keeps the server up at six hang windows and stops it at thirty", async () => {
    const { root, file, totalFile, clock, mgr, spec } = makeEnv("progress");
    mgr.touch({ server: spec, root, abs: file });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    await waitFor(() => countOf(totalFile) > 0);

    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(mgr.status()[0]?.consecutiveTimeouts).toBe(3);

    clock.advance(600);
    await waitFor(() => entryTimes(mgr).lastProgressAt === clock.now());
    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(mgr.status()[0]?.state).toBe("ready");
    expect(mgr.status()[0]?.restarts).toBe(0);

    clock.advance(2_400);
    await waitFor(() => entryTimes(mgr).lastProgressAt === clock.now());
    expect(await mgr.before({ root, abs: file })).toBeNull();
    await waitFor(() => (mgr.status()[0]?.restarts ?? 0) >= 1);
    expect(mgr.status()[0]?.lastError).toBe("stopped answering");
  });

  test("log noise still stops the server at five hang windows", async () => {
    const { root, file, totalFile, clock, mgr, spec } = makeEnv("log");
    mgr.touch({ server: spec, root, abs: file });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    await waitFor(() => countOf(totalFile) > 0);

    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(await mgr.before({ root, abs: file })).toBeNull();

    clock.advance(400);
    await waitFor(() => entryTimes(mgr).lastOutputAt === clock.now());
    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(mgr.status()[0]?.state).toBe("ready");
    expect(mgr.status()[0]?.restarts).toBe(0);

    clock.advance(100);
    await waitFor(() => entryTimes(mgr).lastOutputAt === clock.now());
    expect(await mgr.before({ root, abs: file })).toBeNull();
    await waitFor(() => (mgr.status()[0]?.restarts ?? 0) >= 1);
    expect(mgr.status()[0]?.lastError).toBe("stopped answering");
  });

  test("after progress ends the five-window limit comes back", async () => {
    const { root, file, totalFile, progressFile, clock, mgr, spec } = makeEnv("progress-then-log");
    mgr.touch({ server: spec, root, abs: file });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    await waitFor(() => countOf(progressFile) >= 4 && countOf(totalFile) >= 6);

    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(await mgr.before({ root, abs: file })).toBeNull();

    clock.advance(400);
    await waitFor(() => entryTimes(mgr).lastOutputAt === clock.now());
    expect(entryTimes(mgr).lastProgressAt).toBe(1_000);
    expect(await mgr.before({ root, abs: file })).toBeNull();
    expect(mgr.status()[0]?.state).toBe("ready");
    expect(mgr.status()[0]?.restarts).toBe(0);

    clock.advance(100);
    await waitFor(() => entryTimes(mgr).lastOutputAt === clock.now());
    expect(await mgr.before({ root, abs: file })).toBeNull();
    await waitFor(() => (mgr.status()[0]?.restarts ?? 0) >= 1);
    expect(mgr.status()[0]?.lastError).toBe("stopped answering");
  });
});
