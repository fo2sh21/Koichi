import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecEvent } from "../scenarios/types.ts";
import { computeEdited, copyGradeFiles, firstGoldTurn, goldRecall, questionRecall, questionSuccess, runTask, type GraphSpawn } from "./run-task.ts";

function toolEvent(args: unknown): ExecEvent {
  return { method: "event", params: { sessionId: "s1", item: { type: "tool_call", args } } };
}

function askEvent(): ExecEvent {
  return { method: "event", params: { sessionId: "s1", item: { type: "ask.opened" } } };
}

function textEvent(text: string): ExecEvent {
  return { method: "event", params: { sessionId: "s1", item: { type: "assistant_message", text } } };
}

test("edited merges diff and untracked, drops shared dirs", () => {
  const out = computeEdited("src/a.ts\r\nnode_modules/x/index.js\n", "new.txt\nnode_modules/y\n", ["node_modules"]);
  expect(out).toEqual(["new.txt", "src/a.ts"]);
});

test("goldRecall counts the edited intersection", () => {
  expect(goldRecall(["a", "b"], ["a", "c"])).toBe(0.5);
  expect(goldRecall([], ["a"])).toBe(0);
  expect(goldRecall([], [])).toBe(1);
});

test("questionRecall uses the final message text", () => {
  expect(questionRecall("see evals/graph/tasks.ts for details", ["evals/graph/tasks.ts", "other"])).toBe(0.5);
});

test("firstGoldTurn is 1-based over tool calls and matches backslash args", () => {
  const events = [textEvent("hi"), toolEvent({ path: "unrelated" }), toolEvent({ path: "src\\flag.ts" })];
  expect(firstGoldTurn(events, ["src/flag.ts"])).toBe(2);
  expect(firstGoldTurn(events, ["nope"])).toBeNull();
});

test("questionSuccess is case-insensitive over mustInclude", () => {
  expect(questionSuccess("Use TASKS.TS loader", ["tasks.ts", "loader"])).toBe(true);
  expect(questionSuccess("something else", ["tasks.ts"])).toBe(false);
});

test("grade files overwrite agent-modified files", async () => {
  const taskDir = mkdtempSync(join(tmpdir(), "grade-task-"));
  const ws = mkdtempSync(join(tmpdir(), "grade-ws-"));
  mkdirSync(join(taskDir, "grade", "sub"), { recursive: true });
  writeFileSync(join(taskDir, "grade", "check.txt"), "fixed\n");
  writeFileSync(join(ws, "check.txt"), "agent-broken\n");
  expect(copyGradeFiles(taskDir, ws)).toBe(true);
  expect(await Bun.file(join(ws, "check.txt")).text()).toBe("fixed\n");
  expect(copyGradeFiles(mkdtempSync(join(tmpdir(), "nograde-")), ws)).toBe(false);
});

test("runTask grades success with fake spawns and temp user config", async () => {
  const seenEnvs: (string | undefined)[] = [];
  const seenArgv: string[][] = [];
  const spawn: GraphSpawn = async (argv, opts) => {
    seenArgv.push(argv);
    if (argv.includes("rev-parse")) return { exitCode: 0, stdout: "abc123\n", stderr: "", timedOut: false };
    if (argv.includes("exec")) {
      seenEnvs.push(opts.env?.["KOICHI_USER_CONFIG"]);
      const events: ExecEvent[] = [toolEvent({ path: "src\\flag.ts" }), textEvent("The fix touches tasks.ts loader")];
      return { exitCode: 0, stdout: events.map((e) => JSON.stringify(e)).join("\n"), stderr: "", timedOut: false };
    }
    if (argv.includes("doctor")) {
      seenEnvs.push(opts.env?.["KOICHI_USER_CONFIG"]);
      return {
        exitCode: 0, stdout: JSON.stringify({ sessionId: "s1", runIds: [], totals: { modelCalls: 2, toolCalls: 5, toolCallsByTool: { read: 5 }, tokensIn: 100, tokensCached: 10, tokensNew: 90, tokensOut: 20, tokensReasoning: 0, costUsd: 0.11, cacheShare: 0.1, wallTimeMs: 321, modelCallsPerToolCall: 0.4 }, findings: [] }), stderr: "", timedOut: false,
      };
    }
    if (argv[0] === "git" && argv[1] === "diff") return { exitCode: 0, stdout: "src/flag.ts\n", stderr: "", timedOut: false };
    if (argv[0] === "git" && argv[1] === "ls-files") return { exitCode: 0, stdout: "new.txt\n", stderr: "", timedOut: false };
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
  const wsRoot = mkdtempSync(join(tmpdir(), "rt-wsroot-"));
  const taskDir = mkdtempSync(join(tmpdir(), "rt-task-"));
  mkdirSync(join(taskDir, "grade"), { recursive: true });
  writeFileSync(join(taskDir, "grade", "hidden.txt"), "h\n");
  const srcCfg = join(mkdtempSync(join(tmpdir(), "rt-cfg-")), "config.json");
  writeFileSync(srcCfg, JSON.stringify({ keep: 1 }));
  const result = await runTask({
    task: { id: "t1", repo: "r", kind: "fix", prompt: "fix it", refQuestion: false, gold: { files: ["src/flag.ts"] }, test: { cmd: ["node", "-e", "x"], timeoutSec: 5 }, timeoutSec: 10 },
    arm: { id: "baseline", label: "b", config: { codeGraph: { enabled: false } } },
    runIndex: 0, baseDir: wsRoot, commit: "c", taskDir, stateDir: mkdtempSync(join(tmpdir(), "rt-state-")),
    harnessRoot: wsRoot, shared: [], wsSetup: [], spawn, sourceConfigPath: srcCfg, harnessCommit: "h0",
    makeWorkspace: async () => ({ dir: mkdtempSync(join(wsRoot, "ws-")), junctions: [], notes: [] }),
    now: () => "2026-01-01T00:00:00.000Z",
  });
  expect(result.success).toBe(true);
  expect(result.endedOnAsk).toBe(false);
  expect(result.goldRecall).toBe(1);
  expect(result.firstGoldTurn).toBe(1);
  expect(result.edited).toEqual(["new.txt", "src/flag.ts"]);
  expect(result.toolCalls).toBe(5);
  expect(result.tokensIn).toBe(100);
  expect(result.costUsd).toBe(0.11);
  expect(result.doctorOk).toBe(true);
  expect(result.harnessCommit).toBe("h0");
  expect(seenEnvs.length).toBe(2);
  expect(seenEnvs[0]).toBe(seenEnvs[1]);
  expect(existsSync(seenEnvs[0]!)).toBe(false);
  expect(result.sharedDirty).toBe(false);
  expect(seenArgv.some((a) => a.includes("--approve") && a.includes("none"))).toBe(true);
});

test("runTask marks endedOnAsk and falls back when doctor fails", async () => {
  const spawn: GraphSpawn = async (argv) => {
    if (argv.includes("exec")) {
      return { exitCode: 0, stdout: [askEvent(), toolEvent({}), textEvent("nope")].map((e) => JSON.stringify(e)).join("\n"), stderr: "", timedOut: false };
    }
    if (argv.includes("doctor")) return { exitCode: 1, stdout: "broken", stderr: "", timedOut: false };
    if (argv[0] === "git") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  };
  const root = mkdtempSync(join(tmpdir(), "rt2-"));
  const result = await runTask({
    task: { id: "q1", repo: "r", kind: "question", prompt: "q?", refQuestion: true, gold: { files: ["a"] }, answer: { mustInclude: ["tasks.ts"] }, timeoutSec: 10 },
    arm: { id: "baseline", label: "b", config: {} },
    runIndex: 0, baseDir: root, commit: "c", taskDir: root, stateDir: root,
    harnessRoot: root, shared: [], wsSetup: [], spawn, harnessCommit: "h0",
    makeWorkspace: async () => ({ dir: mkdtempSync(join(root, "ws-")), junctions: [], notes: [] }),
    now: () => "2026-01-01T00:00:00.000Z",
  });
  expect(result.endedOnAsk).toBe(true);
  expect(result.asks).toBe(1);
  expect(result.success).toBe(false);
  expect(result.doctorOk).toBe(false);
  expect(result.toolCalls).toBe(1);
});

test("runTask keeps the exec stderr tail when exec fails", async () => {
  const spawn: GraphSpawn = async (argv) => {
    if (argv.includes("exec")) return { exitCode: 3, stdout: "", stderr: "provider error: 503\n", timedOut: false };
    if (argv[0] === "git") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  };
  const root = mkdtempSync(join(tmpdir(), "rt3-"));
  const result = await runTask({
    task: { id: "q1", repo: "r", kind: "question", prompt: "q?", refQuestion: true, gold: { files: ["a"] }, answer: { mustInclude: ["x"] }, timeoutSec: 10 },
    arm: { id: "baseline", label: "b", config: {} },
    runIndex: 0, baseDir: root, commit: "c", taskDir: root, stateDir: root,
    harnessRoot: root, shared: [], wsSetup: [], spawn, harnessCommit: "h0",
    makeWorkspace: async () => ({ dir: mkdtempSync(join(root, "ws-")), junctions: [], notes: [] }),
    now: () => "2026-01-01T00:00:00.000Z",
  });
  expect(result.exitCode).toBe(3);
  expect(result.notes.join(" ")).toContain("exec exit 3: provider error: 503");
});

test("runTask keeps the test output tail when the grade fails", async () => {
  const spawn: GraphSpawn = async (argv) => {
    if (argv.includes("exec")) return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    if (argv[0] === "git") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    if (argv.includes("grade-cmd")) return { exitCode: 1, stdout: "FAIL m4-grade.spec.ts\n", stderr: "", timedOut: false };
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  };
  const root = mkdtempSync(join(tmpdir(), "rt4-"));
  const result = await runTask({
    task: { id: "f1", repo: "r", kind: "fix", prompt: "fix", refQuestion: false, gold: { files: ["a"] }, test: { cmd: ["node", "grade-cmd"], timeoutSec: 5 }, timeoutSec: 10 },
    arm: { id: "baseline", label: "b", config: {} },
    runIndex: 0, baseDir: root, commit: "c", taskDir: root, stateDir: root,
    harnessRoot: root, shared: [], wsSetup: [], spawn, harnessCommit: "h0",
    makeWorkspace: async () => ({ dir: mkdtempSync(join(root, "ws-")), junctions: [], notes: [] }),
    now: () => "2026-01-01T00:00:00.000Z",
  });
  expect(result.success).toBe(false);
  expect(result.notes.join(" ")).toContain("test exit 1: FAIL m4-grade.spec.ts");
});
