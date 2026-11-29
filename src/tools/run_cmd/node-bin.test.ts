import { describe, expect, test } from "bun:test";
import { resolveNodeBin, resolveNodeBinFor } from "./node-bin.ts";

const NO_NODE_ENV: Record<string, string | undefined> = {
  PATH: "C:\\nonexistent-bin-dir-xyz",
  PATHEXT: ".EXE",
};

describe("resolveNodeBin", () => {
  test("uses a real node binary when one is on PATH", () => {
    const res = resolveNodeBin("D:\\proj", process.env);
    expect(res.ok).toBe(true);
  });
  test("falls back to the current runtime when not compiled", () => {
    const res = resolveNodeBinFor("D:\\proj", NO_NODE_ENV, false);
    expect(res).toEqual({ ok: true, file: process.execPath });
  });
  test("refuses instead of reusing the exe when compiled", () => {
    const res = resolveNodeBinFor("D:\\proj", NO_NODE_ENV, true);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/node runtime not found/);
  });
});
