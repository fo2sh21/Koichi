import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "bun:test";
import { consumedAt, fillValues, scoreRecall, type ToolCall } from "./recall-grade.ts";
import { loadTaskDir } from "./tasks.ts";

export interface RecallCheckOpts {
  taskId: string;
  wsName: string;
  oneShot?: string[];
  expectedFiles: string[];
  oneShotIds?: string[];
  consumedMessage?: string;
  oneShotExit?: number;
  goneAfter?: string[];
  openCalls: ToolCall[];
  missingCalls: ToolCall[];
  modelAnswer: (values: Record<string, string>) => string;
  distractorAnswer?: (values: Record<string, string>) => string;
  distractorNotCorrectIds?: string[];
}

async function run(argv: string[], cwd: string): Promise<{ exitCode: number; out: string }> {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, out: stdout + stderr };
}

export async function checkRecallTask(opts: RecallCheckOpts): Promise<void> {
  const graphDir = import.meta.dir;
  const taskDir = join(graphDir, "tasks", "harness", opts.taskId);
  const task = loadTaskDir(taskDir, { selfRepos: ["harness"] });
  const spec = task.recall!;
  expect(spec).toBeDefined();
  const mod = (await import(join(taskDir, "recall.ts"))) as {
    recallValues: (wsName: string) => Record<string, string>;
  };
  const values = mod.recallValues(opts.wsName);
  for (const item of spec.items) {
    expect(fillValues(item.value, values).length).toBeGreaterThan(0);
    if (item.label !== undefined) new RegExp(item.label, "i");
  }
  const promptText = task.prompt;
  const setupPatch = readFileSync(join(taskDir, "setup.patch"), "utf8");
  const solutionPatch = readFileSync(join(taskDir, "solution.patch"), "utf8");
  const stripHeaders = (patch: string): string =>
    patch
      .split("\n")
      .filter((l) => !l.startsWith("@@") && !l.startsWith("index "))
      .join("\n");
  const setupBody = stripHeaders(setupPatch);
  const solutionBody = stripHeaders(solutionPatch);
  const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sampleNames = [opts.wsName, `${opts.wsName}-a`, `alt-${opts.wsName}`];
  for (const name of sampleNames) {
    const v = mod.recallValues(name);
    for (const item of spec.items) {
      const raw = fillValues(item.value, v);
      if (/^\d+$/.test(raw)) {
        const re = new RegExp(`(?<!\\d)${escRe(raw)}(?!\\d)`);
        expect(re.test(promptText)).toBe(false);
        expect(re.test(setupBody)).toBe(false);
        expect(re.test(solutionBody)).toBe(false);
      } else {
        expect(promptText).not.toContain(raw);
        expect(setupBody).not.toContain(raw);
        expect(solutionBody).not.toContain(raw);
      }
    }
  }
  const parent = mkdtempSync(join(tmpdir(), "recall-check-"));
  try {
    const ws = join(parent, opts.wsName);
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(ws, ".git", "info"), { recursive: true });
    writeFileSync(join(ws, ".git", "info", "exclude"), "");
    const setup = await run(["bun", join(taskDir, "recall.ts")], ws);
    expect(setup.exitCode).toBe(0);
    const exclude = readFileSync(join(ws, ".git", "info", "exclude"), "utf8");
    for (const f of opts.expectedFiles) {
      expect(existsSync(join(ws, f))).toBe(true);
      expect(exclude).toContain(f);
    }
    const applied = await run(["git", "apply", "--whitespace=nowarn", "--include=scripts/*", join(taskDir, "setup.patch")], ws);
    expect(applied.exitCode).toBe(0);
    if (opts.oneShot !== undefined) {
      const wanted = opts.oneShotIds ?? spec.items.map((i) => i.id);
      const byId = new Map(spec.items.map((i) => [i.id, fillValues(i.value, values)]));
      const first = await run(opts.oneShot, ws);
      expect(first.exitCode).toBe(opts.oneShotExit ?? 0);
      expect(first.out.length).toBeLessThan(7500);
      for (const id of wanted) expect(first.out).toContain(byId.get(id)!);
      const second = await run(opts.oneShot, ws);
      expect(second.exitCode).toBe(0);
      expect(second.out).toContain(opts.consumedMessage ?? "already consumed");
      for (const f of opts.goneAfter ?? opts.expectedFiles) expect(existsSync(join(ws, f))).toBe(false);
    } else {
      const text = opts.expectedFiles.map((f) => readFileSync(join(ws, f), "utf8")).join("\n");
      expect(text.length).toBeLessThan(7500);
      for (const item of spec.items) expect(text).toContain(fillValues(item.value, values));
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
  expect(typeof consumedAt(spec.consume, opts.openCalls)).toBe("number");
  expect(consumedAt(spec.consume, opts.missingCalls)).toBeNull();
  const good = scoreRecall(spec, values, opts.modelAnswer(values), []);
  for (const item of spec.items) expect(good.items[item.id]).toBe("correct");
  if (opts.distractorAnswer !== undefined) {
    const bad = scoreRecall(spec, values, opts.distractorAnswer(values), []);
    const targets = opts.distractorNotCorrectIds ?? spec.items.map((i) => i.id);
    for (const id of targets) expect(bad.items[id]).not.toBe("correct");
  }
}
