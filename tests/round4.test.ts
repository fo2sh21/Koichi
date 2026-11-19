import { afterAll, describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { symlinkSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import {
  openLog,
  startRun,
  setRunStatus,
  appendEvent,
  finishRun,
  sweepOrphans,
  rebuildProjections,
  recordBudgetReset,
  budgetWindowStatus,
  readRun,
} from "../src/core/event-log.ts";
import { resumeGraph } from "../src/graph/executor.ts";
import { runDirect, runReadTurns } from "./direct-helper.ts";
import { scripted } from "./scripted-provider.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const linkType = process.platform === "win32" ? "junction" : "dir";

function scratch(name: string): string {
  const dir = join(tmpdir(), `lma-r4-${process.pid}-${name}`);
  __scratchDirs.push(dir);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("round 4: critique requirements", () => {
  test("symlinked project root resolves, real-path escape still denied", async () => {
    const dir = scratch("linkroot");
    const real = join(dir, "real");
    mkdirSync(real);
    writeFileSync(join(real, "f.txt"), "hello");
    const link = join(dir, "link");
    symlinkSync(real, link, linkType);
    const ok = await runDirect(openLog(":memory:"), "link-ok", { tool: "read_file", args: { path: "f.txt" } }, { mode: "build", projectRoot: link });
    expect(ok.status).toBe("succeeded");
    const esc = await runDirect(openLog(":memory:"), "link-esc", { tool: "read_file", args: { path: join("..", "real", "f.txt") } }, { mode: "build", projectRoot: link });
    expect(esc.status).toBe("failed");
    expect(esc.events.some((e) => e.kind === "tool.denied")).toBe(true);
    expect(esc.events.some((e) => e.kind === "tool.result")).toBe(false);
  });

  test("64KB binary refused, multibyte truncation has no trailing replacement char", async () => {
    const dir = scratch("bin");
    writeFileSync(join(dir, "bin.dat"), Buffer.concat([Buffer.from("header"), Buffer.from([0]), Buffer.from("tail")]));
    const bin = await runDirect(openLog(":memory:"), "bin", { tool: "read_file", args: { path: "bin.dat" } }, { mode: "build", projectRoot: dir });
    expect(bin.status).toBe("failed");
    expect(bin.events.some((e) => e.kind === "tool.result" && JSON.parse(e.payload).ok === false)).toBe(true);
    writeFileSync(join(dir, "wide.txt"), "a".repeat(65535) + "é" + "x".repeat(100));
    const wide = await runDirect(openLog(":memory:"), "wide", { tool: "read_file", args: { path: "wide.txt" } }, { mode: "build", projectRoot: dir });
    expect(wide.status).toBe("succeeded");
    const out = wide.events.find((e) => e.kind === "tool.result")!;
    const content = (JSON.parse(out.payload) as { output: { content: string; truncated: boolean } }).output.content;
    expect(content.endsWith("�")).toBe(false);
  });

  test("fault injection: read-only log leaves no contradictory events", async () => {
    const path = join(scratch("ro"), "log.db");
    const w = openLog(path);
    startRun(w, "doomed");
    w.close();
    const ro = new Database(path, { readonly: true });
    const r = await runDirect(ro, "doomed2", { tool: "read_file", args: { path: "package.json" } }, { mode: "build", projectRoot: ROOT });
    ro.close();
    expect(r.status).toBe("failed");
    expect(r.terminal).toBe(true);
    expect(r.maintenanceReadOnly).toBe(true);
    const w2 = openLog(path);
    expect(readRun(w2, "doomed2")).toEqual([]);
    const doomed = w2.query("SELECT status FROM runs WHERE id = 'doomed'").get() as { status: string };
    expect(doomed.status).toBe("proposed");
    w2.close();
  });

  test("kill mid-run followed by recovery marks interrupted", () => {
    const dir = scratch("kill");
    const path = join(dir, "log.db");
    const w = openLog(path);
    startRun(w, "k");
    setRunStatus(w, "k", "approved", "kernel");
    w.close();
    const w2 = openLog(path);
    expect(sweepOrphans(w2, undefined, { stateDir: join(dir, "state") })).toEqual(["k"]);
    const row = w2.query("SELECT status FROM runs WHERE id = 'k'").get() as { status: string };
    expect(row.status).toBe("interrupted");
    expect(rebuildProjections(w2, "k").status).toBe("interrupted");
    w2.close();
  });

  test("live counters equal rebuild for mixed token inputs", () => {
    const db = openLog(":memory:");
    startRun(db, "c");
    appendEvent(db, "c", "model.turn", {}, { actor: "model", tokensIn: 100 });
    appendEvent(db, "c", "model.turn", {}, { actor: "model" });
    appendEvent(db, "c", "model.turn", {}, { actor: "model" });
    appendEvent(db, "c", "tool.result", {}, { actor: "tool", tokensOut: 50 });
    appendEvent(db, "c", "tool.result", {}, { actor: "tool", tokensIn: 10, tokensOut: 20, costUsd: 0.5 });
    appendEvent(db, "c", "tool.result", {}, { actor: "tool" });
    const live = db.query("SELECT steps_used, tokens_used, cost_used FROM budgets WHERE run_id = 'c'").get() as {
      steps_used: number;
      tokens_used: number;
      cost_used: number;
    };
    const rebuilt = rebuildProjections(db, "c");
    expect(live.tokens_used).toBe(180);
    expect(rebuilt.tokens).toBe(180);
    expect(live.cost_used).toBeCloseTo(0.5, 9);
    expect(rebuilt.cost).toBeCloseTo(0.5, 9);
    expect(live.steps_used).toBe(3);
    expect(rebuilt.steps).toBe(3);
  });

  test("budget-exceeded run pauses (never kills), advisory event present", async () => {
    const db = openLog(":memory:");
    const r = await runReadTurns(db, "poor", { tool: "read_file", args: { path: "package.json" } }, { mode: "build", projectRoot: ROOT, maxSteps: 0 });
    expect(r.status).toBe("paused");
    expect(r.terminal).toBe(false);
    expect(r.pauseReason).toBe("budget_threshold");
    const trail = readRun(db, "poor");
    expect(trail.some((e) => e.kind === "budget.exceeded")).toBe(true);
    expect(trail.some((e) => e.kind === "run.paused" && JSON.parse(e.payload).reason === "budget_threshold")).toBe(true);
    const last = trail[trail.length - 1];
    expect(JSON.parse(last.payload)).toEqual({ status: "paused" });
    const resumed = await resumeGraph(db, "poor", {
      mode: "build",
      projectRoot: ROOT,
      budgetGrant: { grantSteps: 1 },
      provider: scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 })),
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.terminal).toBe(true);
  });

  test("newer-schema database left unmodified", () => {
    const path = join(scratch("newer"), "log.db");
    const setup = new Database(path, { create: true });
    setup.exec("CREATE TABLE schema_version (version INTEGER PRIMARY KEY); INSERT INTO schema_version VALUES (999);");
    setup.close();
    const before = readFileSync(path);
    expect(() => openLog(path)).toThrow(/newer/);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test("illegal transitions throw, actor required, cross-run parents refused", () => {
    const db = openLog(":memory:");
    startRun(db, "t");
    expect(() => setRunStatus(db, "t", "succeeded", "kernel")).toThrow(/illegal transition/);
    expect(() => appendEvent(db, "t", "x", {})).toThrow(/actor is required/);
    const ea = appendEvent(db, "t", "x", {}, { actor: "user" });
    startRun(db, "u");
    expect(() => appendEvent(db, "u", "y", {}, { parentId: ea.id, actor: "user" })).toThrow(/belongs/);
  });

  test("home directory scrubbed from stored payloads", () => {
    const db = openLog(":memory:");
    startRun(db, "h");
    const e = appendEvent(db, "h", "tool.result", { path: join(homedir(), "secret.txt") }, { actor: "tool" });
    expect(e.payload.includes(homedir())).toBe(false);
  });

  test("NUL past the old 8KB probe window still refused", async () => {
    const dir = scratch("late-nul");
    writeFileSync(join(dir, "late.bin"), Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0]), Buffer.from("tail")]));
    const r = await runDirect(openLog(":memory:"), "latenul", { tool: "read_file", args: { path: "late.bin" } }, { mode: "build", projectRoot: dir });
    expect(r.events.some((e) => e.kind === "tool.result" && JSON.parse(e.payload).ok === false)).toBe(true);
  });

  test("truncation never leaves a lone surrogate", async () => {
    const dir = scratch("surrogate");
    writeFileSync(join(dir, "astral.txt"), "x".repeat(65530) + "𐀀".repeat(50));
    const r = await runDirect(openLog(":memory:"), "astral", { tool: "read_file", args: { path: "astral.txt" } }, { mode: "build", projectRoot: dir });
    expect(r.status).toBe("succeeded");
    const out = r.events.find((e) => e.kind === "tool.result")!;
    const content = (JSON.parse(out.payload) as { output: { content: string; truncated: boolean } }).output.content;
    const last = content.charCodeAt(content.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  test("finishRun enforces actor and same-run parent", () => {
    const db = openLog(":memory:");
    startRun(db, "fa");
    startRun(db, "fb");
    const ea = appendEvent(db, "fa", "x", {}, { actor: "user" });
    expect(() => finishRun(db, "fb", "tool.result", {}, "failed", { parentId: ea.id, actor: "kernel" })).toThrow(/belongs/);
    expect(() =>
      finishRun(db, "fb", "tool.result", {}, "failed", {} as unknown as { parentId?: number | null; actor: "kernel" }),
    ).toThrow(/actor is required/);
  });

  test("zero-cap pauses at 0 steps, rejects ungranted resume, and counts 1 step after positive grant + model.turn", async () => {
    const db = openLog(":memory:");
    const r = await runReadTurns(db, "onestep", { tool: "read_file", args: { path: "package.json" } }, { mode: "build", projectRoot: ROOT, maxSteps: 0 });
    expect(r.status).toBe("paused");
    const pre = db.query("SELECT steps_used FROM budgets WHERE run_id = 'onestep'").get() as { steps_used: number };
    expect(pre.steps_used).toBe(0);
    expect(() => recordBudgetReset(db, "onestep")).toThrow(/zero-cap rule/);
    recordBudgetReset(db, "onestep", { grantSteps: 1 });
    setRunStatus(db, "onestep", "running", "kernel");
    appendEvent(db, "onestep", "model.turn", { round: 1 }, { actor: "model", tokensIn: 10, tokensOut: 5 });
    const post = db.query("SELECT steps_used FROM budgets WHERE run_id = 'onestep'").get() as { steps_used: number };
    expect(post.steps_used).toBe(1);
    expect(budgetWindowStatus(db, "onestep").windowStepsUsed).toBe(1);
    expect(budgetWindowStatus(db, "onestep").shouldPause).toBe(true);
    const r2 = await runReadTurns(db, "onestep-resume", { tool: "read_file", args: { path: "package.json" } }, { mode: "build", projectRoot: ROOT, maxSteps: 0 });
    expect(r2.status).toBe("paused");
    await expect(
      resumeGraph(db, "onestep-resume", {
        mode: "build",
        projectRoot: ROOT,
        provider: scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 })),
      }),
    ).rejects.toThrow(/zero-cap rule/);
    const resumed = await resumeGraph(db, "onestep-resume", {
      mode: "build",
      projectRoot: ROOT,
      budgetGrant: { grantSteps: 1 },
      provider: scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 })),
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.terminal).toBe(true);
  });
});

const __scratchDirs: string[] = [];
afterAll(() => {
  for (const d of __scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
