import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface Arm {
  id: string;
  label: string;
  config: Record<string, unknown>;
  env?: Record<string, string>;
}

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function deepMerge(base: unknown, over: unknown): unknown {
  if (isPlain(base) && isPlain(over)) {
    const out: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(over)) {
      out[k] = k in out ? deepMerge(out[k], v) : v;
    }
    return out;
  }
  return over;
}

export function loadArms(graphDir: string = import.meta.dir): Arm[] {
  const raw = JSON.parse(readFileSync(join(graphDir, "arms.json"), "utf8")) as unknown;
  const list = Array.isArray(raw) ? raw : (raw as { arms: unknown }).arms;
  if (!Array.isArray(list) || list.length === 0) throw new Error("arms.json must hold a non-empty arm list");
  return (list as unknown[]).map((a, i) => {
    if (!isPlain(a) || typeof a["id"] !== "string" || typeof a["label"] !== "string" || !isPlain(a["config"])) {
      throw new Error(`arms.json[${i}] needs string id, string label and object config`);
    }
    const env = a["env"];
    if (env !== undefined && (!isPlain(env) || Object.values(env).some((v) => typeof v !== "string"))) {
      throw new Error(`arms.json[${i}] env must map names to strings`);
    }
    return { id: a["id"], label: a["label"], config: a["config"], ...(env !== undefined ? { env: env as Record<string, string> } : {}) } as Arm;
  });
}

export function userConfigPath(): string {
  return process.env["KOICHI_USER_CONFIG"] ?? join(homedir(), ".koichi", "config.json");
}

export async function withTempConfig<T>(armConfig: Record<string, unknown>, fn: (tempPath: string) => Promise<T>, sourcePath?: string): Promise<T> {
  const src = sourcePath ?? userConfigPath();
  let base: unknown = {};
  try {
    base = JSON.parse(readFileSync(src, "utf8")) as unknown;
  } catch {
    base = {};
  }
  const dir = mkdtempSync(join(tmpdir(), "koichi-cfg-"));
  const tmp = join(dir, "config.json");
  try {
    writeFileSync(tmp, JSON.stringify(deepMerge(dropArmControlled(base, armConfig), armConfig)), { mode: 0o600 });
    return await fn(tmp);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function dropArmControlled(base: unknown, armConfig: Record<string, unknown>): unknown {
  if (!isPlain(base)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const k of ["codeGraph", "codeMode"]) if (!(k in armConfig)) delete out[k];
  return out;
}
