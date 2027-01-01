import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog, readRun, setRunStatus, startRun } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { appendHookChanged, parseHookChangedEvent } from "../src/core/store/hook-changes.ts";
import { SNAPSHOT_MAX_BYTES } from "../src/core/store/packs.ts";
import { fileFromEvents } from "../src/context/recall/file-from-events.ts";
import { collectActiveEffectRecords } from "../src/graph/verifier-effects.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { makeHookHarness, type HookHarness } from "./hooks-engine-helpers.ts";
import { scripted } from "./scripted-provider.ts";

const harnesses: HookHarness[] = [];
const dbs: Array<ReturnType<typeof openLog>> = [];

function createHarness() {
  const h = makeHookHarness("lma-janitor-inc-");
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

describe("incomplete hook.changed records", () => {
  test("janitor writing a secret value logs incomplete hook.changed without secret text and marks verifier/recall unknown", async () => {
    const { h, db, registry } = createHarness();
    const fakeKey = ["kR", "8mP3qV9xN2", "wT7z"].join("");
    registerLoadedSecret(fakeKey);
    const script = h.writeScript(
      "secret-jan.js",
      `const fs = require("node:fs"); const path = require("node:path");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         fs.writeFileSync(path.join(ev.project, "a.txt"), "val=" + ${JSON.stringify(fakeKey)} + "\\n");
       });`,
    );
    h.writeConfig({ sec: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();
    const hooks = h.openHooks(true);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "clean\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r-sec", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });

    expect(out.events.some((e) => e.payload.includes(fakeKey))).toBe(false);
    const hcEvents = out.events.filter((e) => e.kind === "hook.changed");
    expect(hcEvents).toHaveLength(1);
    const parsed = parseHookChangedEvent(hcEvents[0]!, { stateDir: h.stateDir })!;
    expect(parsed.incomplete).toBe(true);
    expect(parsed.truncated).toBe(false);
    expect(parsed.files.find((f) => f.path === "a.txt")?.unknown).toBe(true);

    const effects = collectActiveEffectRecords(db, "r-sec", h.stateDir);
    expect(effects.some((e) => e.hookChangedUnknown === true)).toBe(true);

    const recall = fileFromEvents(readRun(db, "r-sec"), h.projectRoot, "a.txt", hcEvents[0]!.seq, { seq: 0, content: "clean\n" }, { stateDir: h.stateDir });
    expect(recall.exact).toBe(false);
  });

  test("janitor growing a file past SNAPSHOT_MAX_BYTES logs incomplete hook.changed with unknown file", async () => {
    const { h, db, registry } = createHarness();
    const script = h.writeScript(
      "big-jan.js",
      `const fs = require("node:fs"); const path = require("node:path");
       let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
         const ev = JSON.parse(s);
         fs.writeFileSync(path.join(ev.project, "a.txt"), Buffer.alloc(${SNAPSHOT_MAX_BYTES + 64}, 0x61));
       });`,
    );
    h.writeConfig({ big: { job: "janitor", command: nodeCmd, args: [script], on: ["edit"] } });
    h.approveAll();
    const hooks = h.openHooks(true);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "small\n" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r-big", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      alwaysAllow: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });

    const hcEvents = out.events.filter((e) => e.kind === "hook.changed");
    expect(hcEvents).toHaveLength(1);
    const parsed = parseHookChangedEvent(hcEvents[0]!, { stateDir: h.stateDir })!;
    expect(parsed.incomplete).toBe(true);
    expect(parsed.truncated).toBe(false);
    expect(parsed.files.find((f) => f.path === "a.txt")?.unknown).toBe(true);

    const effects = collectActiveEffectRecords(db, "r-big", h.stateDir);
    expect(effects.some((e) => e.hookChangedUnknown === true)).toBe(true);

    const recall = fileFromEvents(readRun(db, "r-big"), h.projectRoot, "a.txt", hcEvents[0]!.seq, { seq: 0, content: "small\n" }, { stateDir: h.stateDir });
    expect(recall.exact).toBe(false);
  });

  test("appendHookChanged incomplete flag marks record truncated for verifier and recall", () => {
    const { h, db } = createHarness();
    startRun(db, "r-inc");
    setRunStatus(db, "r-inc", "approved", "kernel");
    setRunStatus(db, "r-inc", "running", "kernel");
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const ev = appendHookChanged(db, "r-inc", {
      hook: "fmt",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      files: [],
      incomplete: true,
      incompleteReason: "post_snapshot_failed",
    });
    const parsed = parseHookChangedEvent(ev, { stateDir: h.stateDir })!;
    expect(parsed.incomplete).toBe(true);
    expect(parsed.truncated).toBe(false);
    expect(parsed.incompleteReason).toBe("post_snapshot_failed");

    const recall = fileFromEvents(readRun(db, "r-inc"), h.projectRoot, "a.txt", ev.seq, { seq: -1, content: "hello\n" }, { stateDir: h.stateDir });
    expect(recall.exact).toBe(false);
  });
});
