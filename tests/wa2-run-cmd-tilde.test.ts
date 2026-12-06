import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

describe("wa2 run_cmd tilde paths", () => {
  test("a leading ~ in an argument expands to the home dir like file tools do", () => {
    const r = parseCommand(`node ~${"/"}AppData${"/"}x.js`);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    expect(r.chain.stages).toHaveLength(1);
    expect(r.chain.stages[0]!.argv).toEqual(["node", `${homedir()}/AppData/x.js`]);
  });

  test("a bare ~ expands to the home dir", () => {
    const r = parseCommand("echo ~");
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    expect(r.chain.stages[0]!.argv).toEqual(["echo", homedir()]);
  });

  test("other arguments, including ~other, pass through untouched", () => {
    const r = parseCommand("echo ~other hello");
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    expect(r.chain.stages[0]!.argv).toEqual(["echo", "~other", "hello"]);
  });

  test("tilde expansion applies to every chained stage", () => {
    const r = parseCommand(`node ~${"/"}a.js && node ~${"/"}b.js`);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    expect(r.chain.stages.map((s) => s.argv)).toEqual([
      ["node", `${homedir()}/a.js`],
      ["node", `${homedir()}/b.js`],
    ]);
  });
});
