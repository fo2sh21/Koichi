import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HINT_RULE, reportFromFiles, summarize, summarizeRow2 } from "../evals/skills/report.ts";
import {
  budgetWouldPass,
  isProviderFailure,
  parseRunArgs,
  pendingFrom,
  planRuns,
  providerFailureStreak,
  runCli,
  sumCosts,
  withArmConfig,
} from "../evals/skills/run.ts";
import { loadTasks, readLinesFile, type RunLine } from "../evals/skills/runtime.ts";

const REPO = join(import.meta.dir, "..");
const made: string[] = [];

afterAll(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function line(p: Partial<RunLine> & { row: 1 | 2; task: string; arm: string; rep: number }): RunLine {
  return {
    model: "m",
    commit: "abc1234",
    pass: false,
    checksPassed: 0,
    checksTotal: 1,
    opened: [],
    openedByRead: [],
    hinted: [],
    firstOpenedRight: null,
    needless: false,
    readSwitchedOff: 0,
    readSwitchedOffRefused: 0,
    tokensIn: 0,
    tokensCached: 0,
    tokensOut: 0,
    costUsd: 0,
    modelCalls: 1,
    exitCode: 0,
    timedOut: false,
    error: null,
    wallMs: 1,
    ...p,
  };
}

async function catchError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

async function runRunner(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, join(REPO, "evals", "skills", "run.ts"), ...args], {
    cwd: REPO,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code: code ?? 1, stdout, stderr };
}

describe("skills eval runner controls", () => {
  test("argument parsing and the plan interleave arms rep by rep", () => {
    const opts = parseRunArgs(["--row", "2", "--out", "x.jsonl", "--model", "mocklocal/m", "--max-usd", "5", "--reps", "2", "--only", "relnotes,clamp", "--par", "3"]);
    expect(opts).toEqual({ row: 2, out: "x.jsonl", model: "mocklocal/m", maxUsd: 5, reps: 2, only: ["relnotes", "clamp"], par: 3, dry: false, spent: 0 });
    expect(() => parseRunArgs(["--row", "3"])).toThrow();
    expect(() => parseRunArgs(["--bogus"])).toThrow();
    expect(() => parseRunArgs(["--reps", "0"])).toThrow();
    const tasks = loadTasks();
    const plan = planRuns(1, tasks, 2, ["relnotes", "csv"]).map((p) => `${p.rep}:${p.task.id}:${p.arm}`);
    expect(plan).toEqual([
      "1:relnotes:with",
      "1:relnotes:without",
      "1:csv:with",
      "1:csv:without",
      "2:relnotes:with",
      "2:relnotes:without",
      "2:csv:with",
      "2:csv:without",
    ]);
    const row2 = planRuns(2, tasks, 1, ["relnotes", "clamp"]).map((p) => `${p.task.id}:${p.arm}`);
    expect(row2).toEqual(["relnotes:list", "relnotes:hint", "clamp:list", "clamp:hint"]);
    expect(planRuns(1, tasks, 1, ["csv-rows"])).toEqual([]);
  });

  test("money stop: a run that could pass the cap is not started", async () => {
    const dir = tempDir("koichi-skill-money-");
    const out = join(dir, "out.jsonl");
    writeFileSync(out, `${JSON.stringify(line({ row: 1, task: "relnotes", arm: "with", rep: 1, model: "mocklocal/m", costUsd: 1.0 }))}\n`);
    const before = readFileSync(out, "utf8");
    const missingCfg = join(dir, "no-config-here.json");
    const res = await runRunner(
      ["--row", "1", "--only", "relnotes", "--reps", "1", "--out", out, "--model", "mocklocal/m", "--max-usd", "0.5"],
      { KOICHI_USER_CONFIG: missingCfg },
    );
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("money stop");
    expect(res.stderr).toContain("max-usd");
    expect(readFileSync(out, "utf8")).toBe(before);

    const out2 = join(dir, "out2.jsonl");
    const res2 = await runRunner(
      ["--row", "1", "--only", "relnotes", "--reps", "1", "--out", out2, "--model", "mocklocal/m", "--max-usd", "2", "--spent", "3"],
      { KOICHI_USER_CONFIG: missingCfg },
    );
    expect(res2.code).toBe(0);
    expect(res2.stderr).toContain("money stop");
    expect(existsSync(out2)).toBe(false);

    expect(budgetWouldPass(0, 0.1, 2, 0.25)).toBe(true);
    expect(budgetWouldPass(0, 0.1, 2, 0.3)).toBe(false);
    expect(sumCosts([line({ row: 1, task: "a", arm: "with", rep: 1, costUsd: 0.5 }), line({ row: 1, task: "a", arm: "with", rep: 2, costUsd: 1.0 })])).toEqual({
      spent: 1.5,
      maxCost: 1.0,
      hasUnknown: false,
    });
    expect(sumCosts([line({ row: 1, task: "a", arm: "with", rep: 1, costUsd: null })]).hasUnknown).toBe(true);
  });

  test("restart skips finished combinations and reruns only provider failures with the newest line", () => {
    const tasks = loadTasks();
    const plan = planRuns(1, tasks, 2, ["relnotes"]);
    const base = { row: 1 as const, task: "relnotes", model: "m" };
    const existing: RunLine[] = [
      line({ ...base, arm: "with", rep: 1, pass: true }),
      line({ ...base, arm: "without", rep: 1, error: "provider_error: HTTP 503" }),
      line({ ...base, arm: "without", rep: 1, error: "provider_error: HTTP 429 too many requests" }),
      line({ ...base, arm: "with", rep: 2, error: "provider_error: no connection" }),
      line({ ...base, arm: "with", rep: 2, pass: true }),
    ];
    const pending = pendingFrom(plan, existing, "m").map((p) => `${p.task.id}:${p.arm}:${p.rep}`);
    expect(pending).toEqual(["relnotes:without:1", "relnotes:without:2"]);
    expect(pendingFrom(plan, existing, "other-model")).toHaveLength(4);
    expect(isProviderFailure("provider_error: HTTP 429")).toBe(true);
    expect(isProviderFailure("provider_error: HTTP 502")).toBe(true);
    expect(isProviderFailure("repeated_failures: HTTP 500: boom")).toBe(true);
    expect(isProviderFailure("turn failed: network down")).toBe(true);
    expect(isProviderFailure("Unable to connect. Is the computer able to access the url?")).toBe(true);
    expect(isProviderFailure("turn failed")).toBe(false);
    expect(isProviderFailure("HTTP 401 unauthorized")).toBe(false);
    expect(isProviderFailure("exec exited with code 3")).toBe(false);
    expect(isProviderFailure(null)).toBe(false);
    expect(isProviderFailure("timed out after 360000 ms")).toBe(false);
    const ok = line({ row: 1, task: "relnotes", arm: "with", rep: 1 });
    const failed = line({ row: 1, task: "relnotes", arm: "with", rep: 1, error: "repeated_failures: HTTP 429: slow down" });
    expect(providerFailureStreak(0, ok)).toEqual({ streak: 0, stop: false });
    expect(providerFailureStreak(0, failed)).toEqual({ streak: 1, stop: false });
    expect(providerFailureStreak(1, failed)).toEqual({ streak: 2, stop: false });
    expect(providerFailureStreak(2, failed)).toEqual({ streak: 3, stop: true });
    expect(providerFailureStreak(2, ok)).toEqual({ streak: 0, stop: false });
  });

  test("an out file with unknown cost is refused before anything runs", async () => {
    const dir = tempDir("koichi-skill-unknown-existing-");
    const out = join(dir, "out.jsonl");
    writeFileSync(out, `${JSON.stringify(line({ row: 1, task: "relnotes", arm: "with", rep: 1, model: "mocklocal/m", costUsd: null }))}\n`);
    const res = await runRunner(
      ["--row", "1", "--only", "relnotes", "--reps", "1", "--out", out, "--model", "mocklocal/m", "--max-usd", "5"],
      { KOICHI_USER_CONFIG: join(dir, "missing.json") },
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("unknown cost");
    expect(readLinesFile(out)).toHaveLength(1);
  });

  test("unknown cost in a real run writes null and stops the whole run", async () => {
    const bodies: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    const dir = tempDir("koichi-skill-unknown-run-");
    try {
      const cfg = join(dir, "cfg.json");
      writeFileSync(
        cfg,
        JSON.stringify({ provider: "mocklocal", providers: { mocklocal: { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "m" } } }),
      );
      const out = join(dir, "out.jsonl");
      const res = await runRunner(
        ["--row", "1", "--only", "relnotes", "--reps", "1", "--out", out, "--model", "mocklocal/m", "--max-usd", "1"],
        { KOICHI_USER_CONFIG: cfg },
      );
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("unknown cost");
      const lines = readLinesFile(out);
      expect(lines).toHaveLength(1);
      expect(lines[0]!.costUsd).toBeNull();
      expect(lines[0]!.arm).toBe("with");
      expect(bodies).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("the temp config is removed also when the callback throws", async () => {
    const dir = tempDir("koichi-skill-cfg-");
    const source = join(dir, "source-config.json");
    const fakeKey = ["ev", "fake", "key", "77"].join("-");
    writeFileSync(source, JSON.stringify({ provider: "mocklocal", providers: { mocklocal: { model: "m", apiKey: fakeKey } }, skills: { hint: false } }));
    let captured = "";
    let seen: Record<string, unknown> = {};
    const error = await catchError(
      withArmConfig({ skills: { hint: true } }, source, async (tmp) => {
        captured = tmp;
        seen = JSON.parse(readFileSync(tmp, "utf8")) as Record<string, unknown>;
        expect(existsSync(tmp)).toBe(true);
        throw new Error("boom");
      }),
    );
    expect(error instanceof Error ? error.message : String(error)).toBe("boom");
    expect(seen).toEqual({ provider: "mocklocal", providers: { mocklocal: { model: "m", apiKey: fakeKey } }, skills: { hint: true } });
    expect(captured.length).toBeGreaterThan(0);
    expect(existsSync(dirname(captured))).toBe(false);
    expect(existsSync(source)).toBe(true);

    const okPath = await withArmConfig({ skills: { hint: false } }, source, async (tmp) => tmp);
    expect(existsSync(dirname(okPath))).toBe(false);
    expect(readFileSync(source, "utf8")).toContain(fakeKey);
  });

  test("report maths on a hand-counted file and the hint verdict rule", () => {
    const dir = tempDir("koichi-skill-report-");
    const lines: RunLine[] = [
      line({ row: 1, task: "A", arm: "with", rep: 1, pass: true, tokensIn: 100, tokensOut: 20, costUsd: 0.01 }),
      line({ row: 1, task: "A", arm: "without", rep: 1, pass: false, tokensIn: 80, tokensOut: 10, costUsd: 0.02 }),
      line({ row: 1, task: "A", arm: "with", rep: 2, pass: true, tokensIn: 999, costUsd: 9.99 }),
      line({ row: 1, task: "A", arm: "without", rep: 2, error: "provider_error: HTTP 429", costUsd: 0.5 }),
      line({ row: 1, task: "B", arm: "with", rep: 1, pass: false, tokensIn: 200, costUsd: 0.03 }),
      line({ row: 1, task: "B", arm: "without", rep: 1, pass: false, tokensIn: 50, tokensOut: 10, costUsd: 0.02 }),
      line({ row: 2, task: "relnotes", arm: "list", rep: 1, pass: false, firstOpenedRight: false, costUsd: 0.5, tokensIn: 1 }),
      line({ row: 2, task: "relnotes", arm: "list", rep: 1, pass: true, firstOpenedRight: true, needless: false, tokensIn: 100, tokensOut: 10, costUsd: 0.01 }),
      line({ row: 2, task: "relnotes", arm: "hint", rep: 1, pass: true, firstOpenedRight: true, needless: false, tokensIn: 110, tokensOut: 10, costUsd: 0.011 }),
      line({ row: 2, task: "relnotes", arm: "list", rep: 2, pass: false, firstOpenedRight: false, readSwitchedOff: 1, readSwitchedOffRefused: 1, tokensIn: 50, tokensOut: 5, costUsd: 0.005 }),
      line({ row: 2, task: "relnotes", arm: "hint", rep: 2, pass: true, firstOpenedRight: true, error: "provider_error: HTTP 503", tokensIn: 500, costUsd: 0.1 }),
      line({ row: 2, task: "csv-rows", arm: "list", rep: 1, pass: false, firstOpenedRight: null, needless: true, tokensIn: 80, tokensOut: 8, costUsd: 0.008 }),
      line({ row: 2, task: "csv-rows", arm: "hint", rep: 1, pass: false, firstOpenedRight: null, needless: false, tokensIn: 60, tokensOut: 6, costUsd: 0.006 }),
      line({ row: 2, task: "csv-rows", arm: "list", rep: 2, pass: true, firstOpenedRight: null, needless: false, tokensIn: 90, tokensOut: 9, costUsd: 0.009 }),
      line({ row: 2, task: "csv-rows", arm: "hint", rep: 2, pass: true, firstOpenedRight: null, needless: true, tokensIn: 70, tokensOut: 7, costUsd: 0.007 }),
    ];
    const file = join(dir, "hand.jsonl");
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const { summary, text } = reportFromFiles([file]);
    expect(summary.errors).toHaveLength(2);
    expect(summary.row1).toBeDefined();
    expect(summary.row1!.pairs).toBe(2);
    expect(summary.row1!.with).toMatchObject({ runs: 2, passes: 1, tokens: 320 });
    expect(summary.row1!.with.costUsd).toBeCloseTo(0.04, 9);
    expect(summary.row1!.without).toMatchObject({ runs: 2, passes: 0, tokens: 150 });
    expect(summary.row1!.without.costUsd).toBeCloseTo(0.04, 9);
    expect(summary.row1!.tasks).toEqual([
      { task: "A", pairs: 1, withPass: 1, withoutPass: 0 },
      { task: "B", pairs: 1, withPass: 0, withoutPass: 0 },
    ]);
    expect(summary.row2).toBeDefined();
    const list = summary.row2!.arms.list;
    const hint = summary.row2!.arms.hint;
    expect(summary.row2!.pairs).toBe(3);
    expect(list).toMatchObject({ runs: 3, skillRuns: 1, rightFirst: 1, plainRuns: 2, needless: 1, switchedOff: 0, passes: 2, tokens: 297 });
    expect(list.costUsd).toBeCloseTo(0.027, 9);
    expect(hint).toMatchObject({ runs: 3, skillRuns: 1, rightFirst: 1, plainRuns: 2, needless: 1, switchedOff: 0, passes: 2, tokens: 263 });
    expect(hint.costUsd).toBeCloseTo(0.024, 9);
    expect(summary.row2!.verdict).toEqual({ available: true, rightFirstDelta: 0, needlessDelta: 0, hintOn: false });

    expect(text).toContain("TOTAL");
    expect(text).toContain("1/2 (50.0%)");
    expect(text).toContain("0/2 (0.0%)");
    expect(text).toContain("tokens: with 320, without 150");
    expect(text).toContain("cost USD: with $0.0400, without $0.0400");
    expect(text).toContain("1/1 (100.0%)");
    expect(text).toContain("1/2 (50.0%)");
    expect(text).toContain("2/3 (66.7%)");
    expect(text).toContain("297");
    expect(text).toContain("263");
    expect(text).toContain("$0.0270");
    expect(text).toContain("$0.0240");
    expect(text).toContain("provider_error: HTTP 429");
    expect(text).toContain("provider_error: HTTP 503");
    const textLines = text.trimEnd().split("\n");
    expect(textLines[textLines.length - 1]).toContain(HINT_RULE);
    expect(textLines[textLines.length - 1]).toContain("hint off");

    const pair = (task: string, arm: "list" | "hint", right: boolean | null, needless: boolean): RunLine =>
      line({ row: 2, task, arm, rep: 1, firstOpenedRight: right, needless });
    const positive: RunLine[] = [pair("s1", "list", false, false), pair("s1", "hint", true, false)];
    for (let i = 1; i <= 20; i++) {
      positive.push(pair(`p${i}`, "list", null, false));
      positive.push(pair(`p${i}`, "hint", null, i === 1));
    }
    const good = summarizeRow2(positive);
    expect(good.arms.list.rightFirstRate).toBe(0);
    expect(good.arms.hint.rightFirstRate).toBe(100);
    expect(good.arms.list.needlessRate).toBe(0);
    expect(good.arms.hint.needlessRate).toBe(5);
    expect(good.verdict).toEqual({ available: true, rightFirstDelta: 100, needlessDelta: 5, hintOn: true });

    const tooMany = positive.map((l) => (l.task === "p2" && l.arm === "hint" ? { ...l, needless: true } : l));
    const bad = summarizeRow2(tooMany);
    expect(bad.arms.hint.needlessRate).toBe(10);
    expect(bad.verdict.hintOn).toBe(false);

    const oneArm = summarizeRow2([pair("s1", "list", true, false)]);
    expect(oneArm.verdict.available).toBe(false);
    expect(oneArm.verdict.hintOn).toBe(false);
    expect(summarize([line({ row: 1, task: "A", arm: "with", rep: 1, pass: true, error: "provider_error: HTTP 500" })]).row1!.pairs).toBe(0);
  });

  test("a run that failed for its own reasons counts as failed", () => {
    const summary = summarize([
      line({ row: 1, task: "A", arm: "with", rep: 1, pass: true }),
      line({ row: 1, task: "A", arm: "without", rep: 1, pass: false, error: "timed out after 360000 ms" }),
    ]);
    expect(summary.row1!.pairs).toBe(1);
    expect(summary.row1!.without).toMatchObject({ runs: 1, passes: 0 });
    expect(summary.errors).toHaveLength(1);
  });

  test("runCli reports bad arguments with code 2", async () => {
    const code = await runCli(["--row", "9"]);
    expect(code).toBe(2);
  });
});
