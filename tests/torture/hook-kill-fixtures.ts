import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trustFolder } from "../../src/config/folder-trust.ts";
import { readHookConfig } from "../../src/config/hooks.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../../src/mcp/types.ts";
import { OutsideApprovals } from "../../src/outside/approvals.ts";
import { inspectItem } from "../../src/outside/inspect.ts";
import type { Provider, StreamEvent } from "../../src/providers/types.ts";
import { scratch } from "./fixtures.ts";
export { cleanup } from "./fixtures.ts";
import {
  HUMAN_ADMIN,
  configureLocal,
  isAlive,
  killPids,
  readPids,
  setupKillEnv,
  waitForFile,
  waitForLines,
  type KillEnv,
} from "./mcp-kill-fixtures.ts";

export * from "./mcp-kill-fixtures.ts";

export interface HookPaths {
  mode: string;
  marker: string;
  pid: string;
  childPid: string;
}

export type HookJobName = "bodyguard" | "janitor" | "notify";

export type HookStep =
  | "search"
  | { callId: string; tool?: string }
  | { write: { path: string; content: string } };

export function prepareHookEnv(prefix: string, server = "demo"): KillEnv {
  const env = setupKillEnv(scratch(prefix), server);
  trustFolder(env.s.stateDir, env.s.root);
  configureLocal(env, server);
  return env;
}

export function hookPaths(env: KillEnv, name: string): HookPaths {
  const base = env.s.base;
  const paths: HookPaths = {
    mode: join(base, `${name}.mode`),
    marker: join(base, `${name}.marker`),
    pid: join(base, `${name}.pid`),
    childPid: join(base, `${name}.child.pid`),
  };
  writeFileSync(paths.mode, "normal");
  return paths;
}

export function setHookMode(paths: HookPaths, mode: string): void {
  writeFileSync(paths.mode, mode);
}

export function hookPrelude(paths: HookPaths): string {
  return `const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const MODE = ${JSON.stringify(paths.mode)};
const MARKER = ${JSON.stringify(paths.marker)};
const PID = ${JSON.stringify(paths.pid)};
const CHILD = ${JSON.stringify(paths.childPid)};
fs.appendFileSync(PID, process.pid + "\\n");
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
if (helper.pid) fs.appendFileSync(CHILD, helper.pid + "\\n");
helper.unref();
function mode() {
  try {
    return fs.readFileSync(MODE, "utf8").trim() || "normal";
  } catch {
    return "normal";
  }
}
function mark(tag) {
  fs.appendFileSync(MARKER, tag + " " + process.pid + "\\n");
}
`;
}

export function bodyguardScript(paths: HookPaths): string {
  return `${hookPrelude(paths)}let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const m = mode();
  if (m === "hang") {
    mark("checking");
    setInterval(() => {}, 1 << 30);
    return;
  }
  if (m === "answer-allow-hang") {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n", () => mark("answered"));
    setInterval(() => {}, 1 << 30);
    return;
  }
  if (m === "refuse") {
    process.stdout.write(JSON.stringify({ decision: "refuse", reason: "blocked by guard" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
});
`;
}

export function janitorScript(paths: HookPaths): string {
  return `${hookPrelude(paths)}let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  if (mode() === "halfway") {
    const ev = JSON.parse(raw);
    fs.writeFileSync(path.join(ev.project, "a.txt"), "cha");
    mark("halfway");
    setInterval(() => {}, 1 << 30);
    return;
  }
  mark("done");
});
`;
}

export function notifyScript(paths: HookPaths): string {
  return `${hookPrelude(paths)}let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  if (mode() === "hang") {
    mark("notify");
    setInterval(() => {}, 1 << 30);
    return;
  }
  mark("done");
});
`;
}

export function addHooks(
  env: KillEnv,
  specs: Array<{
    name: string;
    job: HookJobName;
    body: string;
    on?: string[];
    tools?: string[];
    timeoutSeconds?: number;
  }>,
): void {
  const current = JSON.parse(readFileSync(env.userConfig, "utf8")) as Record<string, unknown>;
  const hooks: Record<string, unknown> = { ...(current["hooks"] as Record<string, unknown> | undefined) };
  for (const spec of specs) {
    const script = join(env.s.base, `${spec.name}.hook.js`);
    writeFileSync(script, spec.body, "utf8");
    hooks[spec.name] = {
      job: spec.job,
      command: process.execPath,
      args: [script],
      timeoutSeconds: spec.timeoutSeconds ?? 120,
      ...(spec.on ? { on: spec.on } : {}),
      ...(spec.tools ? { tools: spec.tools } : {}),
    };
  }
  writeFileSync(env.userConfig, JSON.stringify({ ...current, hooks }, null, 2));
  const cfg = readHookConfig({ projectRoot: env.s.root, stateDir: env.s.stateDir });
  const approvals = new OutsideApprovals(env.s.stateDir);
  const names = new Set(specs.map((s) => s.name));
  for (const hook of cfg?.hooks ?? []) {
    if (!names.has(hook.item.name)) continue;
    approvals.approve(hook.item, inspectItem(hook.item, { projectRoot: env.s.root }), HUMAN_ADMIN);
  }
}

export function hookStepProvider(plans: HookStep[][], server = "demo", tool = "act"): () => Provider {
  let planIndex = 0;
  const usage = { inputTokens: 1, outputTokens: 1 };
  return () => {
    const steps = plans[planIndex++] ?? [];
    let stepIndex = 0;
    return {
      id: "fake",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      send(req) {
        if (req.toolNames.length === 0) {
          return (async function* (): AsyncIterable<StreamEvent> {
            yield { type: "text", delta: JSON.stringify({ results: [] }) };
            yield { type: "usage", usage };
            yield { type: "finish", reason: "stop" };
          })();
        }
        const item = steps[stepIndex++];
        return (async function* (): AsyncIterable<StreamEvent> {
          if (item === "search") {
            yield { type: "tool_call", index: 0, id: `fake-${stepIndex}-search`, name: MCP_SEARCH_TOOL, args: { server } };
            yield { type: "usage", usage };
            yield { type: "finish", reason: "tool_calls" };
            return;
          }
          if (item && typeof item === "object" && "callId" in item) {
            yield {
              type: "tool_call",
              index: 0,
              id: `fake-${stepIndex}-call`,
              name: MCP_CALL_TOOL,
              args: { tool: item.tool ?? `${server}__${tool}`, arguments: { callId: item.callId } },
            };
            yield { type: "usage", usage };
            yield { type: "finish", reason: "tool_calls" };
            return;
          }
          if (item && typeof item === "object" && "write" in item) {
            yield {
              type: "tool_call",
              index: 0,
              id: `fake-${stepIndex}-write`,
              name: "write_file",
              args: { path: item.write.path, content: item.write.content },
            };
            yield { type: "usage", usage };
            yield { type: "finish", reason: "tool_calls" };
            return;
          }
          yield { type: "text", delta: "done" };
          yield { type: "usage", usage };
          yield { type: "finish", reason: "stop" };
        })();
      },
    };
  };
}

export async function waitHookMoment(paths: HookPaths, count = 1): Promise<number> {
  await waitForLines(paths.marker, count);
  const pid = readPids(paths.pid)[0];
  if (pid === undefined) throw new Error("hook pid was not recorded");
  return pid;
}

export function hookPids(paths: HookPaths): number[] {
  return [...readPids(paths.pid), ...readPids(paths.childPid)];
}

const HOOK_DAEMON_CHILD = join(import.meta.dir, "hook-daemon-child.ts");

export interface ChildDaemon {
  pid: number;
  endpoint: string;
  exited: Promise<void>;
  child: ChildProcess;
  stderrText: () => string;
}

export async function startHookDaemonChild(env: KillEnv, plan: HookStep[], label: string): Promise<ChildDaemon> {
  const ready = join(env.s.base, `${label}-ready.json`);
  const child = spawn(
    process.execPath,
    [
      HOOK_DAEMON_CHILD,
      JSON.stringify({
        stateDir: env.s.stateDir,
        dbPath: env.s.dbPath,
        readyFile: ready,
        server: "demo",
        plan,
      }),
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  let text: string;
  try {
    text = await waitForFile(ready, 8_000);
  } catch {
    killPids(child.pid ? [child.pid] : []);
    throw new Error(`hook daemon child did not start: ${stderr.slice(-800)}`);
  }
  const readyInfo = JSON.parse(text) as { endpoint: string; pid: number };
  return { pid: readyInfo.pid, endpoint: readyInfo.endpoint, exited, child, stderrText: () => stderr };
}

export function killChildDaemon(daemon: ChildDaemon): void {
  if (daemon.pid > 0 && isAlive(daemon.pid)) killPids([daemon.pid]);
}
