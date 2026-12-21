import { isValidSoftWindow } from "../context/governor.ts";

export interface ContextConfig {
  softWindow?: number;
}

export function parsePositiveWindow(path: string, key: string, raw: unknown): number {
  if (typeof raw !== "number" || !isValidSoftWindow(raw)) {
    throw new Error(`operator config ${path}: ${key} must be a positive integer`);
  }
  return raw;
}

export function parseContextConfig(path: string, raw: unknown, warnings: string[]): ContextConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`operator config ${path}: context must be an object`);
  }
  const out: ContextConfig = {};
  for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
    if (field === "softWindow") out.softWindow = parsePositiveWindow(path, "context.softWindow", value);
    else warnings.push(`operator config ${path}: unknown key "context.${field}" ignored`);
  }
  return out;
}
