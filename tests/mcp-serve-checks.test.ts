import { describe, expect, test } from "bun:test";
import { data, setupServe } from "./mcp-serve-harness.ts";
import { scripted } from "./scripted-provider.ts";

const final = (text: string) => ({ finalAnswer: text, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });
const write = (path: string, content: string) => ({
  proposals: [{ tool: "write_file", args: { path, content } }],
  stopReason: "continue" as const,
  tokensIn: 1,
  tokensOut: 1,
});
const run = (command: string) => ({
  proposals: [{ tool: "run_cmd", args: { command } }],
  stopReason: "continue" as const,
  tokensIn: 1,
  tokensOut: 1,
});

const PASS_TEST = [
  'import test from "node:test";',
  'test("ok", () => {});',
  "",
].join("\n");
const ASSERT_TEST = [
  'import assert from "node:assert";',
  'import test from "node:test";',
  'test("ok", () => { assert.equal(1, 1); });',
  "",
].join("\n");
const FAIL_TEST = [
  'import test from "node:test";',
  'test("bad", () => { throw new Error("boom"); });',
  "",
].join("\n");

describe("mcp-serve checks", () => {
  test("a plain answer has no checks", async () => {
    const h = await setupServe(() => scripted([final("hello")]));
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "hello" });
      expect("checks" in started).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  test("an edit without tests is not verified", async () => {
    const h = await setupServe(() => scripted([write("new.txt", "hello"), final("done")]));
    try {
      const started = data(await h.value().call("start_run", { prompt: "write", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "done", checks: "not_verified" });
    } finally {
      await h.cleanup();
    }
  });

  test("passing tests report passed", async () => {
    const h = await setupServe(() => scripted([write("check.test.mjs", PASS_TEST), run("node --test check.test.mjs"), final("done")]));
    try {
      const started = data(await h.value().call("start_run", { prompt: "test", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "done", checks: "passed" });
    } finally {
      await h.cleanup();
    }
  });

  test("failing tests report failed", async () => {
    const h = await setupServe(() => scripted([write("check.test.mjs", FAIL_TEST), run("node --test check.test.mjs"), final("done")]));
    try {
      const started = data(await h.value().call("start_run", { prompt: "test", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "done", checks: "failed" });
    } finally {
      await h.cleanup();
    }
  });

  test("an edit after passing tests is not verified", async () => {
    const h = await setupServe(() =>
      scripted([
        write("check.test.mjs", PASS_TEST),
        run("node --test check.test.mjs"),
        write("later.txt", "changed after tests"),
        final("done"),
      ]),
    );
    try {
      const started = data(await h.value().call("start_run", { prompt: "test then edit", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "done", checks: "not_verified" });
    } finally {
      await h.cleanup();
    }
  });

  test("passing tests that removed assertions report passed and testsChanged", async () => {
    const provider = scripted([
      write("check.test.mjs", ASSERT_TEST),
      run("node --test check.test.mjs"),
      final("first"),
      write("check.test.mjs", PASS_TEST),
      run("node --test check.test.mjs"),
      final("second"),
    ]);
    const h = await setupServe(() => provider);
    try {
      const started = data(await h.value().call("start_run", { prompt: "first", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "first" });
      const second = data(await h.value().call("send_message", { sessionId: started.sessionId, text: "second" }));
      expect(second).toMatchObject({ state: "finished", answer: "second", checks: "passed", testsChanged: true });
    } finally {
      await h.cleanup();
    }
  });

  test("a command that changes nothing after passing tests keeps passed", async () => {
    const h = await setupServe(() =>
      scripted([
        write("check.test.mjs", PASS_TEST),
        run("node --test check.test.mjs"),
        run('node -e "process.exit(0)"'),
        final("done"),
      ]),
    );
    try {
      const started = data(await h.value().call("start_run", { prompt: "test then noop", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "done", checks: "passed" });
    } finally {
      await h.cleanup();
    }
  });
});
