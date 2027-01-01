import { expect, test } from "bun:test";
import { extract } from "../../src/index/extract.ts";
import { createParsePool } from "../../src/index/pool.ts";

const SRC = "export class A { m() { return b(); } }\nexport const C = 1;\n";

test("workers return what in-process extraction returns", async () => {
  const pool = createParsePool({ workers: 2 });
  try {
    const got = await Promise.all([pool.parse("typescript", SRC), pool.parse("python", "def f():\n  pass\n"), pool.parse("typescript", SRC)]);
    expect(got[0]).toEqual(await extract("typescript", SRC));
    expect(got[1]).toEqual(await extract("python", "def f():\n  pass\n"));
    expect(got[2]).toEqual(got[0]);
  } finally {
    pool.close();
  }
});

test("a timed-out parse rejects and a closed pool refuses work", async () => {
  const pool = createParsePool({ workers: 1, timeoutMs: 1 });
  const big = "export function f() {}\n".repeat(50_000);
  await expect(pool.parse("typescript", big)).rejects.toThrow(/timed out/);
  pool.close();
  await expect(pool.parse("typescript", SRC)).rejects.toThrow(/closed/);
  const fresh = createParsePool({ workers: 1 });
  try {
    expect((await fresh.parse("typescript", SRC)).defs.length).toBeGreaterThan(0);
  } finally {
    fresh.close();
  }
});

test("a timed-out parse does not take queued parses down with it", async () => {
  const pool = createParsePool({ workers: 1, timeoutMs: 2_000 });
  try {
    const big = pool.parse("typescript", "export function f() { return g(1); }\n".repeat(150_000));
    const queued = pool.parse("typescript", SRC);
    await expect(big).rejects.toThrow(/timed out/);
    expect(await queued).toEqual(await extract("typescript", SRC));
  } finally {
    pool.close();
  }
});

test("closing rejects running and queued parses", async () => {
  const pool = createParsePool({ workers: 1 });
  const got = Promise.allSettled([pool.parse("typescript", SRC), pool.parse("typescript", SRC)]);
  pool.close();
  expect((await got).map((r) => r.status === "rejected" && String(r.reason))).toEqual(["Error: parse pool closed", "Error: parse pool closed"]);
});

test("idle workers close and the next parse starts a new one", async () => {
  const pool = createParsePool({ workers: 2, idleMs: 20 });
  try {
    for (let round = 0; round < 2; round++) {
      const got = await Promise.all([pool.parse("typescript", SRC), pool.parse("typescript", SRC)]);
      expect(got[1]).toEqual(await extract("typescript", SRC));
      while (pool.live > 0) await Bun.sleep(5);
    }
  } finally {
    pool.close();
  }
});

test("a parse longer than the idle time keeps its worker", async () => {
  const pool = createParsePool({ workers: 1, idleMs: 1 });
  try {
    expect((await pool.parse("typescript", "export function f() {}\n".repeat(5_000))).defs.length).toBe(5_000);
  } finally {
    pool.close();
  }
});

test("an unknown language rejects without killing the worker", async () => {
  const pool = createParsePool({ workers: 1 });
  try {
    await expect(pool.parse("cobol", "x")).rejects.toThrow(/no extractor/);
    expect((await pool.parse("typescript", SRC)).defs.length).toBeGreaterThan(0);
  } finally {
    pool.close();
  }
});
