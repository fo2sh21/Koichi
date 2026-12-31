import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { parseHookChangedEvent } from "../src/core/store/hook-changes.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { makeHookHarness, type HookHarness } from "./hooks-engine-helpers.ts";
import { scripted } from "./scripted-provider.ts";

const harnesses: HookHarness[] = [];
const dbs: Array<ReturnType<typeof openLog>> = [];

function createHarness() {
  const h = makeHookHarness("lma-hook-janitor-");
  harnesses.push(h);
  const db = openLog(":memory:");
  dbs.push(db);
  return { h, db, registry: defaultRegistry() };
}

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const nodeCmd = process.execPath;

describe("engine edit janitor hooks", () => {
  test("runs after write_file, records hook.changed with created flag, drops readSet so next edit demands read, and adds pending note", async () => {
    const { h, db, registry } = createHarness();
    const script = h.writeScript(
      "fmt.js",
      `const fs = require("node:fs"); const path = require("node:path");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         for (const f of ev.files) {
           const abs = path.join(ev.project, f);
           if (fs.existsSync(abs)) fs.writeFileSync(abs, fs.readFileSync(abs, "utf8").toUpperCase());
         }
         fs.writeFileSync(path.join(ev.project, "gen.txt"), "generated\\n");
       });`,
    );
    h.writeConfig({ fmt: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();
    const hooks = h.openHooks(true);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hello\n" } }] },
      { proposals: [{ tool: "edit_file", args: { path: "a.txt", old_string: "HELLO", new_string: "BYE" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });

    expect(out.status).toBe("succeeded");
    expect(readFileSync(join(h.projectRoot, "a.txt"), "utf8")).toBe("HELLO\n");
    const hcEvents = out.events.filter((e) => e.kind === "hook.changed");
    expect(hcEvents).toHaveLength(1);
    const parsed = parseHookChangedEvent(hcEvents[0]!, { stateDir: h.stateDir })!;
    const aEntry = parsed.files.find((f) => f.path === "a.txt")!;
    const genEntry = parsed.files.find((f) => f.path === "gen.txt")!;
    expect(aEntry.created).toBeUndefined();
    expect(genEntry.created).toBe(true);

    const deniedEdit = out.events.filter(
      (e) => e.kind === "tool.denied" && JSON.parse(e.payload).tool === "edit_file",
    );
    expect(deniedEdit).toHaveLength(1);
    expect(String(JSON.parse(deniedEdit[0]!.payload).reason)).toContain("read a.txt before writing it");

    const noteReq = JSON.stringify(provider.requests[1]);
    expect(noteReq).toContain("An edit hook changed 2 files:");
  });

  test("records changes even when janitor crashes after modifying files", async () => {
    const { h, db, registry } = createHarness();
    const script = h.writeScript(
      "crash.js",
      `const fs = require("node:fs"); const path = require("node:path");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         fs.writeFileSync(path.join(ev.project, "side.txt"), "partial\\n");
         process.exit(3);
       });`,
    );
    h.writeConfig({ crash: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();
    const hooks = h.openHooks(true);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hi\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });

    expect(out.status).toBe("succeeded");
    expect(out.events.filter((e) => e.kind === "hook.changed")).toHaveLength(1);
    expect(out.events.some((e) => e.kind === "loop.warn" && JSON.parse(e.payload).hook === "crash")).toBe(true);
  });

  test("never runs janitor in plan mode or untrusted folder", async () => {
    const { h, db, registry } = createHarness();
    const marker = join(h.base, "ran");
    const script = h.writeScript("m.js", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);
    h.writeConfig({ fmt: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();

    const p1 = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hi\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    await runGraph(db, "r-untrusted", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p1,
      model: "stub",
      hooks: h.openHooks(false),
    });
    expect(require("node:fs").existsSync(marker)).toBe(false);

    const p2 = scripted([
      { proposals: [{ tool: "write_file", args: { path: "b.txt", content: "hi\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    await runGraph(db, "r-plan", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "plan",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p2,
      model: "stub",
      hooks: h.openHooks(true),
    });
    expect(require("node:fs").existsSync(marker)).toBe(false);
  });

  test("interrupt during janitor records changes first, then finishes interrupted", async () => {
    const { h, db, registry } = createHarness();
    const script = h.writeScript(
      "slow.js",
      `const fs = require("node:fs"); const path = require("node:path");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         fs.writeFileSync(path.join(ev.project, "before-stop.txt"), "kept\\n");
         setTimeout(() => {}, 5000);
       });`,
    );
    h.writeConfig({ slow: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();
    const hooks = h.openHooks(true);
    const ac = new AbortController();
    const started = setInterval(() => {
      if (!existsSync(join(h.projectRoot, "before-stop.txt"))) return;
      clearInterval(started);
      ac.abort(new Error("user stop"));
    }, 20);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hi\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r-int", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      signal: ac.signal,
      hooks,
    });

    expect(out.status).toBe("interrupted");
    expect(out.events.filter((e) => e.kind === "hook.changed")).toHaveLength(1);
    const hc = parseHookChangedEvent(out.events.find((e) => e.kind === "hook.changed")!, { stateDir: h.stateDir })!;
    expect(hc.files.some((f) => f.path === "before-stop.txt")).toBe(true);
  });

  test("pending note names at most 10 files when janitor changes more than 10", async () => {
    const { h, db, registry } = createHarness();
    const script = h.writeScript(
      "many.js",
      `const fs = require("node:fs"); const path = require("node:path");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(ev.project, "f" + i + ".txt"), String(i));
       });`,
    );
    h.writeConfig({ many: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();
    const hooks = h.openHooks(true);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hi\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r-many", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });

    expect(out.status).toBe("succeeded");
    const noteText = JSON.stringify(provider.requests[1]);
    expect(noteText).toContain("An edit hook changed 12 files:");
    expect(noteText).toContain("and 2 more.");
    expect(noteText).not.toContain("f8.txt");
  });

  test("does not start edit janitor when the edit touched no file inside the project", async () => {
    const { h, db, registry } = createHarness();
    const marker = join(h.base, "outside-ran");
    const outsideDir = join(h.base, "outside");
    require("node:fs").mkdirSync(outsideDir, { recursive: true });
    const script = h.writeScript("m.js", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);
    h.writeConfig({ fmt: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();
    const hooks = h.openHooks(true);
    const outFile = join(outsideDir, "note.txt");

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: outFile, content: "ext\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r-ext", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      outsideRootPolicy: { allowedRoots: [outsideDir] },
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });
    expect(out.status).toBe("succeeded");
    expect(require("node:fs").existsSync(marker)).toBe(false);
    expect(out.events.filter((e) => e.kind === "checkpoint.created" && JSON.parse(e.payload).label === "PRE_EXEC")).toHaveLength(0);
  });

  test("records every janitor hook and its own hash when several run for one edit", async () => {
    const { h, db, registry } = createHarness();
    const s1 = h.writeScript(
      "j1.js",
      `const fs = require("node:fs"); const path = require("node:path");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         fs.writeFileSync(path.join(ev.project, "one.txt"), "1");
       });`,
    );
    const s2 = h.writeScript(
      "j2.js",
      `const fs = require("node:fs"); const path = require("node:path");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         fs.writeFileSync(path.join(ev.project, "two.txt"), "2");
       });`,
    );
    h.writeConfig({
      j1: { job: "janitor", command: nodeCmd, args: [s1], on: ["edit"] },
      j2: { job: "janitor", command: nodeCmd, args: [s2], on: ["edit"] },
    });
    h.approveAll();
    const hooks = h.openHooks(true);
    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hi\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r-multi", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });
    expect(out.status).toBe("succeeded");
    const hcEv = out.events.find((e) => e.kind === "hook.changed")!;
    const parsed = parseHookChangedEvent(hcEv, { stateDir: h.stateDir })!;
    expect(typeof parsed.hook).toBe("string");
    expect(typeof parsed.hash).toBe("string");
    expect(parsed.hooks).toHaveLength(2);
    expect(parsed.hooks!.map((r) => r.hook)).toEqual(["j1", "j2"]);
    expect(parsed.hooks![0]!.hash).not.toBe(parsed.hooks![1]!.hash);
    const approved = h.approvals.list();
    expect(parsed.hooks![0]!.hash).toBe(approved.find((a) => a.name === "j1")!.hash);
    expect(parsed.hooks![1]!.hash).toBe(approved.find((a) => a.name === "j2")!.hash);
  });

  test("passes ..notes.txt to edit janitor while skipping paths outside the project", async () => {
    const { h, db, registry } = createHarness();
    const { mkdirSync } = await import("node:fs");
    const outsideDir = join(h.base, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const seenPath = join(h.stateDir, "seen-files.json");
    const script = h.writeScript(
      "record-files.js",
      `const fs = require("node:fs");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         const prev = fs.existsSync(${JSON.stringify(seenPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(seenPath)}, "utf8")) : [];
         prev.push(ev.files);
         fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify(prev));
       });`,
    );
    h.writeConfig({ rec: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();
    const hooks = h.openHooks(true);
    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "..notes.txt", content: "hi\n" } }] },
      { proposals: [{ tool: "write_file", args: { path: join(outsideDir, "outside.txt"), content: "out\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r-dotdot", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      outsideRootPolicy: { allowedRoots: [outsideDir], projectRoots: [outsideDir] },
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });
    expect(out.status).toBe("succeeded");
    expect(JSON.parse(readFileSync(seenPath, "utf8"))).toEqual([["..notes.txt"]]);
  });
});
