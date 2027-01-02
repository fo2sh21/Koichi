import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { makeHookHarness, type HookHarness } from "./hooks-engine-helpers.ts";
import { scripted } from "./scripted-provider.ts";

const harnesses: HookHarness[] = [];
const dbs: Array<ReturnType<typeof openLog>> = [];

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  for (const h of harnesses.splice(0)) await h.cleanup();
});

test("changing a hook's script file stops it while it is running", async () => {
  const h = makeHookHarness("lma-f7-codechg-");
  harnesses.push(h);
  const db = openLog(":memory:");
  dbs.push(db);
  const pidFile = join(h.base, "guard.pid");
  const script = h.writeScript(
    "guard.js",
    `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
  );
  h.writeConfig({ guard: { job: "bodyguard", command: process.execPath, args: [script], timeoutSeconds: 20 } });
  h.approveAll();
  const hooks = h.openHooks();
  const ac = new AbortController();
  const provider = scripted([
    { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
    { finalAnswer: "done", stopReason: "completed" },
  ]);
  writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
  const running = runGraph(db, "r-chg", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
    mode: "build",
    attended: true,
    projectRoot: h.projectRoot,
    stateDir: h.stateDir,
    registry: defaultRegistry(),
    provider,
    model: "stub",
    hooks,
    signal: ac.signal,
  });
  const deadline = Date.now() + 5_000;
  while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(20);
  expect(existsSync(pidFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(isPidAlive(pid)).toBe(true);
  appendFileSync(script, "\n// changed while running\n");
  const stopDeadline = Date.now() + 4_000;
  while (isPidAlive(pid) && Date.now() < stopDeadline) await Bun.sleep(50);
  const stillAlive = isPidAlive(pid);
  ac.abort();
  await running;
  expect(stillAlive).toBe(false);
}, 20_000);

test("changing a hook's definition stops it while it is running", async () => {
  const h = makeHookHarness("lma-f7-defchg-");
  harnesses.push(h);
  const db = openLog(":memory:");
  dbs.push(db);
  const pidFile = join(h.base, "guard.pid");
  const script = h.writeScript(
    "guard.js",
    `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
  );
  h.writeConfig({ guard: { job: "bodyguard", command: process.execPath, args: [script], timeoutSeconds: 20 } });
  h.approveAll();
  const hooks = h.openHooks();
  const ac = new AbortController();
  const provider = scripted([
    { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
    { finalAnswer: "done", stopReason: "completed" },
  ]);
  writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
  const running = runGraph(db, "r-def", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
    mode: "build",
    attended: true,
    projectRoot: h.projectRoot,
    stateDir: h.stateDir,
    registry: defaultRegistry(),
    provider,
    model: "stub",
    hooks,
    signal: ac.signal,
  });
  const deadline = Date.now() + 5_000;
  while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(20);
  expect(existsSync(pidFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(isPidAlive(pid)).toBe(true);
  h.writeConfig({ guard: { job: "bodyguard", command: process.execPath, args: [script], timeoutSeconds: 21 } });
  const stopDeadline = Date.now() + 4_000;
  while (isPidAlive(pid) && Date.now() < stopDeadline) await Bun.sleep(50);
  const stillAlive = isPidAlive(pid);
  ac.abort();
  await running;
  expect(stillAlive).toBe(false);
}, 20_000);

test("a bodyguard changed while it is checking still refuses the call", async () => {
  const h = makeHookHarness("lma-f7-bgchg-");
  harnesses.push(h);
  const db = openLog(":memory:");
  dbs.push(db);
  const ready = join(h.base, "ready");
  const go = join(h.base, "go");
  const script = h.writeScript(
    "guard.js",
    `const fs = require("node:fs");
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(ready)}, "1");
  const start = Date.now();
  while (!fs.existsSync(${JSON.stringify(go)}) && Date.now() - start < 12000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
});`,
  );
  h.writeConfig({ guard: { job: "bodyguard", command: process.execPath, args: [script], timeoutSeconds: 15 } });
  h.approveAll();
  const hooks = h.openHooks();
  const provider = scripted([
    { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hi\n" } }] },
    { finalAnswer: "done", stopReason: "completed" },
  ]);
  const running = runGraph(db, "r-bg", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
    mode: "build",
    attended: true,
    projectRoot: h.projectRoot,
    stateDir: h.stateDir,
    registry: defaultRegistry(),
    provider,
    model: "stub",
    hooks,
  });
  const deadline = Date.now() + 5_000;
  while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);
  expect(existsSync(ready)).toBe(true);
  appendFileSync(script, "\n// changed during the check\n");
  writeFileSync(go, "1");
  const out = await running;
  expect(existsSync(join(h.projectRoot, "a.txt"))).toBe(false);
  const denied = out.events.filter((e) => e.kind === "tool.denied");
  expect(denied).toHaveLength(1);
  expect(JSON.parse(denied[0]!.payload)).toMatchObject({ refusedBy: "hook", hook: "guard", hookKind: "changed" });
}, 20_000);

test("a bodyguard whose settings file is deleted while it is checking refuses the call", async () => {
  const h = makeHookHarness("lma-f7-cfgdel-");
  harnesses.push(h);
  const db = openLog(":memory:");
  dbs.push(db);
  const ready = join(h.base, "ready");
  const go = join(h.base, "go");
  const script = h.writeScript(
    "guard.js",
    `const fs = require("node:fs");
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(ready)}, "1");
  const start = Date.now();
  while (!fs.existsSync(${JSON.stringify(go)}) && Date.now() - start < 12000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
});`,
  );
  h.writeConfig({ guard: { job: "bodyguard", command: process.execPath, args: [script], timeoutSeconds: 15 } });
  h.approveAll();
  const hooks = h.openHooks();
  const provider = scripted([
    { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hi\n" } }] },
    { finalAnswer: "done", stopReason: "completed" },
  ]);
  const running = runGraph(db, "r-bg", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
    mode: "build",
    attended: true,
    projectRoot: h.projectRoot,
    stateDir: h.stateDir,
    registry: defaultRegistry(),
    provider,
    model: "stub",
    hooks,
  });
  const deadline = Date.now() + 5_000;
  while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);
  expect(existsSync(ready)).toBe(true);
  rmSync(userConfigPathForState(h.stateDir));
  writeFileSync(go, "1");
  const out = await running;
  expect(existsSync(join(h.projectRoot, "a.txt"))).toBe(false);
  const denied = out.events.filter((e) => e.kind === "tool.denied");
  expect(denied).toHaveLength(1);
  expect(JSON.parse(denied[0]!.payload)).toMatchObject({ refusedBy: "hook", hook: "guard", hookKind: "changed" });
}, 20_000);

test("a data file named by a running hook changing does not stop it", async () => {
  const h = makeHookHarness("lma-f7-data-");
  harnesses.push(h);
  const data = join(h.base, "data.txt");
  const script = h.writeScript(
    "notify.js",
    `const fs = require("node:fs");
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(join(h.base, "started"))}, "1");
  const start = Date.now();
  while (Date.now() - start < 1500) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  process.stdout.write(fs.readFileSync(${JSON.stringify(data)}, "utf8"));
});`,
  );
  writeFileSync(data, "before\n");
  h.writeConfig({ ping: { job: "notify", command: process.execPath, args: [script, data] } });
  h.approveAll();
  const hooks = h.openHooks();
  const use = hooks.set.look("notify")[0]!;
  expect(use.state).toBe("approved");
  if (use.state !== "approved") return;
  const running = hooks.launcher.run(use.hook.item, {
    sessionId: "s1",
    projectRoot: h.projectRoot,
    limitMs: 5_000,
    input: "{}",
  });
  const started = join(h.base, "started");
  const deadline = Date.now() + 5_000;
  while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(20);
  expect(existsSync(started)).toBe(true);
  writeFileSync(data, "after\n");
  const out = await running;
  expect(out.stdout).toBe("after\n");
}, 20_000);

test("a janitor that rewrites its own code file ends as a warning and keeps its recorded changes", async () => {
  const h = makeHookHarness("lma-f7-selfcode-");
  harnesses.push(h);
  const db = openLog(":memory:");
  dbs.push(db);
  const script = join(h.hooksDir, "fmt.js");
  writeFileSync(
    script,
    `const fs = require("node:fs");
const path = require("node:path");
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const ev = JSON.parse(raw);
  fs.writeFileSync(path.join(ev.project, "made.txt"), "made\\n");
  fs.appendFileSync(${JSON.stringify(script)}, "\\n// self edit\\n");
});`,
  );
  h.writeConfig({ fmt: { job: "janitor", command: process.execPath, args: [script], on: ["edit"] } });
  h.approveAll();
  const hooks = h.openHooks();
  const provider = scripted([
    { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hello\n" } }] },
    { finalAnswer: "done", stopReason: "completed" },
  ]);
  const out = await runGraph(db, "r-self", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
    mode: "build",
    alwaysAllow: true,
    projectRoot: h.projectRoot,
    stateDir: h.stateDir,
    registry: defaultRegistry(),
    provider,
    model: "stub",
    hooks,
  });
  expect(out.status).toBe("succeeded");
  const warns = out.events
    .filter((e) => e.kind === "loop.warn")
    .map((e) => JSON.parse(e.payload) as { kind?: string; message?: string; hook?: string });
  const janitorWarn = warns.find((w) => w.kind === "hook_janitor" && w.hook === "fmt");
  expect(janitorWarn?.message).toContain("changed since it was approved");
  const changed = out.events.filter((e) => e.kind === "hook.changed");
  expect(changed).toHaveLength(1);
  expect(JSON.parse(changed[0]!.payload).files.map((f: { path: string }) => f.path)).toContain("made.txt");
}, 20_000);
