import { describe, expect, test } from "bun:test";
import { runProbes } from "../src/context/probe-gate.ts";

const one = (summary: string, name: "file" | "value", value: string): boolean => runProbes(summary, [{ name, value }])[0]!.found;

describe("tighter probe matching (#223)", () => {
  test("a summary that disowns the true value does not state it", () => {
    expect(one("port=8080 is wrong, use 8081 instead.", "value", "port=8080")).toBe(false);
    expect(one("The port isn't port=8080.", "value", "port=8080")).toBe(false);
  });

  test("a plain or later restated value still counts", () => {
    expect(one("Server listens on port=8080.", "value", "port=8080")).toBe(true);
    expect(one("8081 was wrong. The real one is port=8080.", "value", "port=8080")).toBe(true);
  });

  test("a disowning word on another bullet line does not count against the value", () => {
    expect(one("## State\n- port=8080\n- tests not run yet\n- use retries instead of sleeps", "value", "port=8080")).toBe(true);
    expect(one("- host=db.internal is used\n- timeout=30", "value", "host=db.internal")).toBe(true);
  });

  test("a same-basename file in another folder does not count", () => {
    expect(one("Edited src/other/login.ts.", "file", "src/auth/login.ts")).toBe(false);
  });

  test("the full path, a shorter tail, an absolute path or a bare basename count", () => {
    expect(one("Edited src/auth/login.ts.", "file", "src/auth/login.ts")).toBe(true);
    expect(one("Edited auth/login.ts.", "file", "src/auth/login.ts")).toBe(true);
    expect(one("Edited D:\\proj\\src\\auth\\login.ts.", "file", "src/auth/login.ts")).toBe(true);
    expect(one("Edited `login.ts` to fix it.", "file", "src/auth/login.ts")).toBe(true);
    expect(one("Edited src/x/login.ts.", "file", "login.ts")).toBe(true);
  });

  test("a longer name that ends with the basename does not count", () => {
    expect(one("Edited src/auth/old-login.ts.", "file", "src/auth/login.ts")).toBe(false);
  });
});
