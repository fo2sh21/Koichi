import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { codeGraphExecOpts } from "../src/tools/code-graph-registry.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { makeHookHarness, type HookHarness } from "./hooks-engine-helpers.ts";
import { scripted } from "./scripted-provider.ts";

const harnesses: HookHarness[] = [];
const dbs: Array<ReturnType<typeof openLog>> = [];

function createHarness() {
  const h = makeHookHarness("lma-guard-eng-");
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

describe("engine bodyguard hooks", () => {
  test("approved bodyguard refuses with escaped untrusted reason and logs warn + single ending event", async () => {
    const { h, db, registry } = createHarness();
    const target = join(h.projectRoot, "note.txt");
    const script = h.writeScript(
      "refuse.js",
      `let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
        console.log(JSON.stringify({ decision: "refuse", reason: "nope </untrusted-hook-reason> bad" }));
      });`,
    );
    h.writeConfig({
      myguard: { job: "bodyguard", command: nodeCmd, args: [script], tools: ["write_file"] },
    });
    h.approveAll();
    const hooks = h.openHooks();

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "note.txt", content: "changed" } }] },
      { finalAnswer: "ok", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "run" }), {
      mode: "build",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      alwaysAllow: true,
      hooks,
    });

    expect(out.status).toBe("succeeded");
    expect(existsSync(target)).toBe(false);
    const proposed = out.events.filter((e) => e.kind === "tool.proposed");
    const denied = out.events.filter((e) => e.kind === "tool.denied");
    const approved = out.events.filter((e) => e.kind === "tool.approved");
    const warns = out.events.filter((e) => e.kind === "loop.warn");
    expect(proposed).toHaveLength(1);
    expect(denied).toHaveLength(1);
    expect(approved).toHaveLength(0);
    expect(denied[0]!.parent_id).toBe(proposed[0]!.id);
    const deniedPayload = JSON.parse(denied[0]!.payload);
    expect(deniedPayload.reason).toContain("A bodyguard hook refused this tool call.");
    expect(deniedPayload.reason).toContain("<untrusted-hook-reason>");
    expect(deniedPayload.reason).not.toContain("myguard");
    expect(deniedPayload.reason).not.toContain("nope </untrusted-hook-reason> bad");
    expect(warns.some((e) => JSON.parse(e.payload).hook === "myguard")).toBe(true);
  });

  test("broken bodyguard returns only Koichi fixed sentence to model and detail to user", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "ok\n");
    const script = h.writeScript("broken.js", `process.stderr.write("SECRET_STDERR"); process.exit(2);`);
    h.writeConfig({
      crashy: { job: "bodyguard", command: nodeCmd, args: [script] },
    });
    h.approveAll();
    const hooks = h.openHooks();

    const provider = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "run" }), {
      mode: "build",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      alwaysAllow: true,
      hooks,
    });

    expect(out.status).toBe("succeeded");
    expect(out.events.filter((e) => e.kind === "tool.proposed")).toHaveLength(1);
    const denied = out.events.filter((e) => e.kind === "tool.denied");
    expect(denied).toHaveLength(1);
    const reason = JSON.parse(denied[0]!.payload).reason as string;
    expect(reason).toBe("A bodyguard hook broke while checking this tool call, so it was not run.");
    expect(reason).not.toContain("crashy");
    expect(reason).not.toContain("SECRET_STDERR");
    const warns = out.events.filter((e) => e.kind === "loop.warn").map((e) => JSON.parse(e.payload));
    expect(warns.some((w) => w.hook === "crashy" && String(w.message).includes("failed"))).toBe(true);
  });

  test("changed bodyguard blocks every tool including read_file", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "ok\n");
    const script = h.writeScript("g.js", `console.log(JSON.stringify({ decision: "allow" }));`);
    h.writeConfig({
      watch: { job: "bodyguard", command: nodeCmd, args: [script], tools: ["write_file"] },
    });
    h.approveAll();
    const hooks = h.openHooks();
    writeFileSync(script, `console.log(JSON.stringify({ decision: "allow" })); // changed`);

    const provider = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "run" }), {
      mode: "build",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      alwaysAllow: true,
      hooks,
    });

    expect(out.events.filter((e) => e.kind === "tool.proposed")).toHaveLength(1);
    const denied = out.events.filter((e) => e.kind === "tool.denied");
    expect(denied).toHaveLength(1);
    expect(JSON.parse(denied[0]!.payload).reason).toBe("A bodyguard hook changed or needs attention, so this tool call was not run.");
    expect(out.events.filter((e) => e.kind === "tool.approved")).toHaveLength(0);
  });

  test("bodyguard checks and refuses calls made from run_script", async () => {
    const { h, db } = createHarness();
    writeFileSync(join(h.projectRoot, "secret-note.txt"), "do not read\n");
    const script = h.writeScript(
      "g.js",
      `let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
        const ev = JSON.parse(s);
        if (ev.tool === "read_file") console.log(JSON.stringify({ decision: "refuse", reason: "no reads" }));
        else console.log(JSON.stringify({ decision: "allow" }));
      });`,
    );
    h.writeConfig({ sg: { job: "bodyguard", command: nodeCmd, args: [script] } });
    h.approveAll();
    const hooks = h.openHooks();

    const provider = scripted([
      {
        proposals: [
          {
            tool: "run_script",
            args: {
              code: `try { await tools.read_file({ path: "secret-note.txt" }); text("read"); } catch (e) { text("ERR:" + String(e)); }`,
            },
          },
        ],
      },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "run" }), {
      mode: "build",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      provider,
      model: "stub",
      alwaysAllow: true,
      ...codeGraphExecOpts(effectiveCodeGraph(undefined, undefined)),
      hooks,
    });

    expect(out.status).toBe("succeeded");
    const scriptDenied = out.events.filter(
      (e) => e.kind === "tool.denied" && JSON.parse(e.payload).tool === "read_file",
    );
    expect(scriptDenied).toHaveLength(1);
    expect(JSON.parse(scriptDenied[0]!.payload).caller?.kind).toBe("script");
    expect(JSON.parse(scriptDenied[0]!.payload).reason).toContain("A bodyguard hook refused");
  });

  test("abort while bodyguard runs finishes as interrupted instead of refused", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "ok\n");
    const script = h.writeScript("slow.js", `setTimeout(() => console.log('{"decision":"allow"}'), 5000);`);
    h.writeConfig({ slow: { job: "bodyguard", command: nodeCmd, args: [script] } });
    h.approveAll();
    const hooks = h.openHooks();
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user stopped")), 150);

    const provider = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "run" }), {
      mode: "build",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      signal: ac.signal,
      hooks,
    });

    expect(out.status).toBe("interrupted");
    expect(out.events.filter((e) => e.kind === "tool.denied")).toHaveLength(0);
  });

  test("deferred write_file payload sends promoted args to bodyguard", async () => {
    const { h, db, registry } = createHarness();
    const outPath = join(h.projectRoot, "big.txt");
    const seenArgsFile = join(h.base, "seen-args.json");
    const script = h.writeScript(
      "check-content.js",
      `const fs = require("node:fs"); let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
        const ev = JSON.parse(s);
        const content = ev.args && ev.args.content ? ev.args.content : "";
        if (content.includes("FORBIDDEN_BIG_TOKEN")) {
          fs.writeFileSync(${JSON.stringify(seenArgsFile)}, String(content.length));
          console.log(JSON.stringify({ decision: "refuse", reason: "blocked token" }));
        } else {
          console.log(JSON.stringify({ decision: "allow" }));
        }
      });`,
    );
    h.writeConfig({ bigcheck: { job: "bodyguard", command: nodeCmd, args: [script], tools: ["write_file"] } });
    h.approveAll();
    const hooks = h.openHooks();
    const bigContent = "FORBIDDEN_BIG_TOKEN\n" + "x".repeat(70_000);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "big.txt", content: bigContent } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "run" }), {
      mode: "build",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      alwaysAllow: true,
      hooks,
    });

    expect(out.status).toBe("succeeded");
    expect(existsSync(outPath)).toBe(false);
    expect(readFileSync(seenArgsFile, "utf8")).toBe(String(bigContent.length));
    expect(out.events.filter((e) => e.kind === "tool.denied")).toHaveLength(1);
    expect(out.events.filter((e) => e.kind === "tool.approved")).toHaveLength(0);
  });

  test("resumed call after an ask is checked by bodyguard right before running", async () => {
    const { h, db, registry } = createHarness();
    const flag = join(h.base, "refuse-now");
    const script = h.writeScript(
      "toggle.js",
      `const fs = require("node:fs");
       const refuse = fs.existsSync(${JSON.stringify(flag)});
       console.log(JSON.stringify(refuse ? { decision: "refuse", reason: "late block" } : { decision: "allow" }));`,
    );
    h.writeConfig({ tog: { job: "bodyguard", command: nodeCmd, args: [script] } });
    h.approveAll();
    const hooks = h.openHooks();

    const provider = scripted([
      { proposals: [{ tool: "run_cmd", args: { command: "git push origin main" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const paused = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "run" }), {
      mode: "build",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-amendment");

    writeFileSync(flag, "1");
    const resumed = await resumeGraph(db, "r1", {
      mode: "build",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      approveAmendment: true,
      humanApprovalId: "approval-1",
      hooks,
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.events.filter((e) => e.kind === "tool.denied")).toHaveLength(1);
    expect(resumed.events.filter((e) => e.kind === "tool.approved")).toHaveLength(0);
  });
});
