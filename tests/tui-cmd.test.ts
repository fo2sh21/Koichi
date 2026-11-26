import { expect, test } from "bun:test";
import { parseTuiArgs } from "../src/runtime/tui-cmd.ts";

test("tui args default to build mode on cwd", () => {
  const opts = parseTuiArgs([]);
  expect(opts.mode).toBe("build");
  expect(opts.projectRoot).toBe(process.cwd());
  expect(opts.sessionId).toBeUndefined();
  expect(opts.noDaemon).toBe(false);
});

test("tui args accept session resume and model", () => {
  const opts = parseTuiArgs(["--session", "s1", "--model", "m", "--mode", "plan", "--title=t", "--no-daemon"]);
  expect(opts.sessionId).toBe("s1");
  expect(opts.model).toBe("m");
  expect(opts.mode).toBe("plan");
  expect(opts.title).toBe("t");
  expect(opts.noDaemon).toBe(true);
});

test("tui args reject bad mode and unknown flags", () => {
  expect(() => parseTuiArgs(["--mode", "fast"])).toThrow();
  expect(() => parseTuiArgs(["--bogus"])).toThrow();
  expect(() => parseTuiArgs(["--session"])).toThrow();
});

test("tui --continue resumes the latest session and excludes --session", () => {
  expect(parseTuiArgs(["--continue"]).continueLast).toBe(true);
  expect(parseTuiArgs([]).continueLast).toBe(false);
  expect(() => parseTuiArgs(["--continue", "--session", "s1"])).toThrow();
});
