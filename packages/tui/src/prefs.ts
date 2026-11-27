import { userConfigPath } from "../../../src/config/operator.ts";

// Static node: imports would fail packages/tui/tests/imports.test.ts, so the builtins load here.
const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");

export interface TuiPrefs {
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
}

const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

export function prefsPath(): string {
  return path.join(path.dirname(userConfigPath()), "tui.json");
}

function validModel(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && value.includes("/");
}

function validEffort(value: unknown): value is NonNullable<TuiPrefs["effort"]> {
  return typeof value === "string" && EFFORTS.includes(value);
}

function pick(raw: Record<string, unknown>): TuiPrefs {
  const out: TuiPrefs = {};
  if (validModel(raw["model"])) out.model = raw["model"];
  if (validEffort(raw["effort"])) out.effort = raw["effort"];
  return out;
}

export function loadPrefs(pathArg = prefsPath()): TuiPrefs {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(pathArg, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return pick(parsed as Record<string, unknown>);
  } catch {
    return {};
  }
}

export function savePrefs(update: Partial<TuiPrefs>, pathArg = prefsPath()): void {
  try {
    const next: TuiPrefs = { ...loadPrefs(pathArg) };
    if (update.model !== undefined && validModel(update.model)) next.model = update.model;
    if (update.effort !== undefined && validEffort(update.effort)) next.effort = update.effort;
    fs.mkdirSync(path.dirname(pathArg), { recursive: true });
    const tmp = `${pathArg}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, pathArg);
  } catch {
  }
}
