import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";

export type Check =
  | { kind: "file"; path: string; exists: boolean }
  | { kind: "matches" | "notMatches"; path: string; pattern: string; flags?: string }
  | { kind: "jsonPath"; path: string; jsonPath: string; equals: unknown }
  | { kind: "cmd"; argv: string[] };

export interface CheckResult {
  index: number;
  kind: string;
  ok: boolean;
  detail?: string;
}

export interface GradeResult {
  pass: boolean;
  passed: number;
  total: number;
  results: CheckResult[];
}

const CMD_TIMEOUT_MS = 30_000;

function inside(root: string, rel: string): string {
  if (typeof rel !== "string" || rel.length === 0 || isAbsolute(rel)) {
    throw new Error(`check path must be a relative path: ${JSON.stringify(rel)}`);
  }
  const base = resolve(root);
  const abs = resolve(base, rel);
  const back = relative(base, abs);
  if (back === "" || back.startsWith("..") || isAbsolute(back)) {
    throw new Error(`check path leaves the workspace: ${rel}`);
  }
  return abs;
}

function readText(root: string, rel: string): string | null {
  const abs = inside(root, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) return null;
  return readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
}

export function readJsonPath(value: unknown, path: string): { found: boolean; value?: unknown } {
  if (path === "" || path === "$") return { found: true, value };
  const cleaned = path.replace(/^\$\.?/, "").replace(/^\./, "");
  let current: unknown = value;
  for (const segment of cleaned.split(".")) {
    const match = /^([A-Za-z0-9_$-]*)((?:\[\d+\])*)$/.exec(segment);
    if (!match) return { found: false };
    if (match[1] !== "") {
      if (typeof current !== "object" || current === null || Array.isArray(current) || !Object.hasOwn(current, match[1])) {
        return { found: false };
      }
      current = (current as Record<string, unknown>)[match[1]];
    }
    for (const index of match[2]!.matchAll(/\[(\d+)\]/g)) {
      const i = Number(index[1]);
      if (!Array.isArray(current) || i >= current.length) return { found: false };
      current = current[i];
    }
  }
  return { found: true, value: current };
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (typeof a !== "object") return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(rb, k) && deepEqual(ra[k], rb[k]));
}

function allowedCommand(argv: readonly string[]): boolean {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string") return false;
  const name = basename(argv[0]).toLowerCase().replace(/\.(exe|cmd)$/, "");
  return name === "bun" || name === "git";
}

async function runCmd(root: string, argv: string[]): Promise<{ exitCode: number; output: string; timedOut: boolean }> {
  const name = basename(argv[0]).toLowerCase().replace(/\.(exe|cmd)$/, "");
  const command = name === "bun" ? [process.execPath, ...argv.slice(1)] : [argv[0]!, ...argv.slice(1)];
  const proc = Bun.spawn(command, { cwd: root, stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {}
  }, CMD_TIMEOUT_MS);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, output: `${stdout}${stderr}`.trim().slice(-400), timedOut };
  } finally {
    clearTimeout(timer);
  }
}

function tail(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 240 ? `${clean.slice(0, 240)}...` : clean;
}

async function runOne(root: string, check: Check): Promise<{ ok: boolean; detail?: string }> {
  switch (check.kind) {
    case "file": {
      const abs = inside(root, check.path);
      const there = existsSync(abs) && statSync(abs).isFile();
      return there === check.exists ? { ok: true } : { ok: false, detail: `file ${check.path} ${there ? "exists" : "is missing"}` };
    }
    case "matches":
    case "notMatches": {
      const text = readText(root, check.path);
      if (text === null) return { ok: false, detail: `file ${check.path} is missing` };
      const re = new RegExp(check.pattern, check.flags ?? "m");
      const hit = re.test(text);
      const ok = check.kind === "matches" ? hit : !hit;
      return ok ? { ok: true } : { ok: false, detail: `pattern ${check.kind === "matches" ? "not found" : "found"} in ${check.path}` };
    }
    case "jsonPath": {
      const text = readText(root, check.path);
      if (text === null) return { ok: false, detail: `file ${check.path} is missing` };
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, detail: `file ${check.path} is not valid JSON` };
      }
      const found = readJsonPath(parsed, check.jsonPath);
      if (!found.found) return { ok: false, detail: `${check.jsonPath} not found in ${check.path}` };
      return deepEqual(found.value, check.equals)
        ? { ok: true }
        : { ok: false, detail: `${check.jsonPath} is ${tail(JSON.stringify(found.value) ?? "undefined")}` };
    }
    case "cmd": {
      if (!allowedCommand(check.argv)) throw new Error(`cmd checks may only run bun or git: ${JSON.stringify(check.argv[0])}`);
      const result = await runCmd(root, check.argv);
      if (result.timedOut) return { ok: false, detail: "command timed out" };
      return result.exitCode === 0
        ? { ok: true }
        : { ok: false, detail: `exit ${result.exitCode}${result.output ? `: ${tail(result.output)}` : ""}` };
    }
  }
}

export async function gradeWorkspace(workspace: string, checks: readonly Check[]): Promise<GradeResult> {
  const results: CheckResult[] = [];
  for (let index = 0; index < checks.length; index++) {
    const check = checks[index]!;
    const outcome = await runOne(workspace, check);
    results.push({ index, kind: check.kind, ...outcome });
  }
  const passed = results.filter((r) => r.ok).length;
  return { pass: results.length > 0 && passed === results.length, passed, total: results.length, results };
}
