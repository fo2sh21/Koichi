import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export type GraphTaskKind = "fix" | "feature" | "refactor" | "question";

export interface GraphTask {
  id: string;
  repo: string;
  commit?: string;
  kind: GraphTaskKind;
  prompt: string;
  refQuestion: boolean;
  gold: { files: string[]; symbols?: string[] };
  test?: { cmd: string[]; timeoutSec: number };
  answer?: { mustInclude: string[] };
  wsSetup?: string[][];
  recall?: RecallSpec;
  timeoutSec: number;
}

export interface RecallItem {
  id: string;
  value: string;
  label?: string;
}

export interface RecallRule {
  id: string;
  tools: string[];
  arg: string;
  pattern: string;
}

export interface RecallSpec {
  items: RecallItem[];
  rules: RecallRule[];
  redo: RecallRule[];
  consume: RecallRule[];
  mustDelete: string[];
}

export interface LoadTaskOpts {
  selfRepos?: string[];
}

function fail(file: string, field: string, msg: string): never {
  throw new Error(`${file}: field ${JSON.stringify(field)} ${msg}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function reqString(raw: Record<string, unknown>, file: string, field: string): string {
  const v = raw[field];
  if (typeof v !== "string" || v.length === 0) fail(file, field, "must be a non-empty string");
  return v as string;
}

function reqNumber(raw: Record<string, unknown>, file: string, field: string, key?: string): number {
  const v = raw[key ?? field];
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) fail(file, field, "must be a positive number");
  return v as number;
}

function checkGoldPath(file: string, p: unknown): string {
  if (typeof p !== "string" || p.length === 0) fail(file, "gold.files", "must be non-empty strings");
  const s = p as string;
  if (s.includes("\\") || s.startsWith("/") || s.split("/").includes("..")) {
    fail(file, "gold.files", `must be repo-relative forward-slash paths, got ${JSON.stringify(s)}`);
  }
  return s;
}

export function validateTask(raw: unknown, file: string, dirId: string, opts: LoadTaskOpts = {}): GraphTask {
  if (!isRecord(raw)) throw new Error(`${file}: task root must be an object`);
  const id = reqString(raw, file, "id");
  if (id !== dirId) throw new Error(`${file}: id ${JSON.stringify(id)} does not match directory name ${JSON.stringify(dirId)}`);
  const repo = reqString(raw, file, "repo");
  const kind = raw["kind"];
  if (kind !== "fix" && kind !== "feature" && kind !== "refactor" && kind !== "question") {
    fail(file, "kind", "must be one of fix|feature|refactor|question");
  }
  const prompt = reqString(raw, file, "prompt");
  if (typeof raw["refQuestion"] !== "boolean") fail(file, "refQuestion", "must be a boolean");
  if (!isRecord(raw["gold"])) fail(file, "gold", "must be an object");
  const goldRaw = raw["gold"] as Record<string, unknown>;
  if (!Array.isArray(goldRaw["files"]) || goldRaw["files"].length === 0) fail(file, "gold.files", "must be a non-empty array");
  const files = (goldRaw["files"] as unknown[]).map((p) => checkGoldPath(file, p));
  let symbols: string[] | undefined;
  if (goldRaw["symbols"] !== undefined) {
    if (!Array.isArray(goldRaw["symbols"]) || goldRaw["symbols"].some((s) => typeof s !== "string")) {
      fail(file, "gold.symbols", "must be an array of strings");
    }
    symbols = goldRaw["symbols"] as string[];
  }
  let test: GraphTask["test"];
  if (kind === "question") {
    if (raw["test"] !== undefined) fail(file, "test", "must be absent for question tasks");
  } else {
    if (!isRecord(raw["test"])) fail(file, "test", "must be an object for non-question tasks");
    const t = raw["test"] as Record<string, unknown>;
    if (!Array.isArray(t["cmd"]) || t["cmd"].length === 0 || (t["cmd"] as unknown[]).some((c) => typeof c !== "string")) {
      fail(file, "test.cmd", "must be a non-empty array of strings");
    }
    const testTimeoutSec = reqNumber(t, file, "test.timeoutSec", "timeoutSec");
    test = { cmd: t["cmd"] as string[], timeoutSec: testTimeoutSec };
  }
  let answer: GraphTask["answer"];
  if (kind === "question" || raw["answer"] !== undefined) {
    if (!isRecord(raw["answer"])) fail(file, "answer", "must be an object for question tasks");
    const a = raw["answer"] as Record<string, unknown>;
    if (!Array.isArray(a["mustInclude"]) || a["mustInclude"].length === 0 || (a["mustInclude"] as unknown[]).some((s) => typeof s !== "string")) {
      fail(file, "answer.mustInclude", "must be a non-empty array of strings");
    }
    answer = { mustInclude: a["mustInclude"] as string[] };
  }
  const timeoutSec = reqNumber(raw, file, "timeoutSec");
  const task: GraphTask = {
    id, repo, kind, prompt, refQuestion: raw["refQuestion"] as boolean,
    gold: symbols === undefined ? { files } : { files, symbols }, timeoutSec,
  };
  if (raw["commit"] !== undefined) {
    if (typeof raw["commit"] !== "string" || (raw["commit"] as string).length === 0) fail(file, "commit", "must be a non-empty string");
    task.commit = raw["commit"] as string;
  } else if ((opts.selfRepos ?? []).includes(repo)) {
    fail(file, "commit", `is required when the repo ${JSON.stringify(repo)} is self`);
  }
  if (test !== undefined) task.test = test;
  if (answer !== undefined) task.answer = answer;
  if (raw["wsSetup"] !== undefined) {
    const w = raw["wsSetup"];
    if (!Array.isArray(w) || w.some((a) => !Array.isArray(a) || a.length === 0 || (a as unknown[]).some((x) => typeof x !== "string"))) {
      fail(file, "wsSetup", "must be an array of non-empty string arrays");
    }
    task.wsSetup = w as string[][];
  }
  if (raw["recall"] !== undefined) task.recall = validateRecall(raw["recall"], file);
  return task;
}

function validateRecall(raw: unknown, file: string): RecallSpec {
  if (!isRecord(raw)) fail(file, "recall", "must be an object");
  const r = raw as Record<string, unknown>;
  const list = (field: string): Record<string, unknown>[] => {
    const v = r[field] ?? [];
    if (!Array.isArray(v) || v.some((x) => !isRecord(x))) fail(file, `recall.${field}`, "must be an array of objects");
    return v as Record<string, unknown>[];
  };
  const items = list("items").map((x) => {
    const item: RecallItem = { id: reqString(x, file, "id"), value: reqString(x, file, "value") };
    if (x["label"] !== undefined) item.label = reqString(x, file, "label");
    return item;
  });
  const rule = (x: Record<string, unknown>): RecallRule => {
    if (!Array.isArray(x["tools"]) || (x["tools"] as unknown[]).some((t) => typeof t !== "string")) fail(file, "recall rule tools", "must be an array of strings");
    const pattern = reqString(x, file, "pattern");
    new RegExp(pattern, "i");
    return { id: reqString(x, file, "id"), tools: x["tools"] as string[], arg: reqString(x, file, "arg"), pattern };
  };
  const mustDelete = r["mustDelete"] ?? [];
  if (!Array.isArray(mustDelete) || mustDelete.some((m) => typeof m !== "string")) fail(file, "recall.mustDelete", "must be an array of strings");
  return { items, rules: list("rules").map(rule), redo: list("redo").map(rule), consume: list("consume").map(rule), mustDelete: mustDelete as string[] };
}

export function taskWsSetup(task: Pick<GraphTask, "wsSetup">, taskDir: string): string[][] {
  const dir = taskDir.replaceAll("\\", "/");
  return (task.wsSetup ?? []).map((argv) => argv.map((a) => a.replaceAll("{{taskDir}}", dir)));
}

export function loadTaskDir(taskDir: string, opts: LoadTaskOpts = {}): GraphTask {
  const file = join(taskDir, "task.json");
  if (!existsSync(file)) throw new Error(`${file}: task.json not found`);
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  return validateTask(raw, file, basename(taskDir), opts);
}

export function selfRepoNames(graphDir: string): string[] {
  const file = join(graphDir, "repos.json");
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, { self?: boolean }>;
  return Object.entries(raw).filter(([, v]) => v.self === true).map(([k]) => k);
}

export function loadRepoTasks(graphDir: string): GraphTask[] {
  const tasksRoot = join(graphDir, "tasks");
  const selfRepos = selfRepoNames(graphDir);
  const out: GraphTask[] = [];
  if (!existsSync(tasksRoot)) return out;
  for (const repo of readdirSync(tasksRoot).sort()) {
    const repoDir = join(tasksRoot, repo);
    if (!statSync(repoDir).isDirectory()) continue;
    for (const id of readdirSync(repoDir).sort()) {
      const taskDir = join(repoDir, id);
      if (!statSync(taskDir).isDirectory()) continue;
      out.push(loadTaskDir(taskDir, { selfRepos }));
    }
  }
  return out;
}

export function resolveTestCmd(cmd: string[], ws: string): string[] {
  const mapped = cmd.map((c) => c.replaceAll("{{ws}}", ws));
  if (mapped[0] === ".venv/bin/python") {
    const win = join(ws, ".venv", "Scripts", "python.exe");
    if (existsSync(win)) mapped[0] = win;
  }
  return mapped;
}

export function gradeDir(taskDir: string): string {
  return join(taskDir, "grade");
}

export function taskDirFor(graphDir: string, task: Pick<GraphTask, "repo" | "id">): string {
  return join(graphDir, "tasks", task.repo, task.id);
}
