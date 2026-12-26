import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
