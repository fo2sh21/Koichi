import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { OutsideProcess } from "../src/outside/process.ts";

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-process-hardening-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function start(script: string, name: string, startLimitMs = 5000, onOutput: (chunk: Buffer) => void = () => {}) {
  const file = join(base, name);
  writeFileSync(file, script);
  return new OutsideProcess({
    file: process.execPath,
    args: [file],
    cwd: base,
    env: process.env as Record<string, string>,
    startLimitMs,
    onOutput,
  });
}

test("endless and oversized limits are clamped instead of firing immediately", async () => {
  const lingering = `setInterval(() => {}, 1000);`;
  const p = start(lingering, "endless-start.js", Number.POSITIVE_INFINITY);
  const big = start(lingering, "oversized-start.js", 2_147_483_648);
  try {
    await sleep(80);
    expect(p.endReason).toBeNull();
    expect(big.endReason).toBeNull();
    const answer = await p.call(sleep(120).then(() => "ok"), {
      limitMs: Number.POSITIVE_INFINITY,
      stallMs: 2_147_483_648,
      maxOutputBytes: Number.POSITIVE_INFINITY,
    });
    expect(answer).toBe("ok");
    expect(p.endReason).toBeNull();
  } finally {
    await p.stop("done");
    await big.stop("done");
  }
});

test("stop clears its five second wait timer once the program is gone", async () => {
  const p = start(`setInterval(() => {}, 1000);`, "stop-timer.js");
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pending = new Set<unknown>();
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(fn, ms, ...args);
    if (ms === 5000) pending.add(handle);
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: unknown) => {
    pending.delete(handle);
    return realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  }) as unknown as typeof clearTimeout;
  try {
    await p.stop("done");
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
  expect(pending.size).toBe(0);
});

test("stderrTail scrubs secrets and copies the tail bytes", async () => {
  const secret = "hardening-secret-value-98765";
  registerLoadedSecret(secret);
  const p = start(`process.stderr.write("leak ${secret} end\\n");`, "stderr-secret.js");
  await p.exited;
  const tail = p.stderrTail();
  expect(tail).not.toContain(secret);
  expect(tail).toContain("[REDACTED:VALUE]");
  expect(tail).toContain("end");
});
