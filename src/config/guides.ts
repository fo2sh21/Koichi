import { OUTSIDE_ITEM_NAME, OUTSIDE_NAME_MAX, outsideItem, type OutsideItem } from "../outside/item.ts";
import { UNSAFE_KEYS } from "./pricing-config.ts";

export interface GuideConfig {
  readonly description: string;
  readonly command: string;
  readonly args: readonly string[];
}

export type GuidesConfig = Record<string, GuideConfig>;

const DISALLOWED_FIELDS = new Set([
  "env",
  "cwd",
  "workdir",
  "workingDir",
  "workingFolder",
  "dir",
  "folder",
  "url",
  "headers",
]);

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

export function parseGuidesConfig(path: string, raw: unknown, warnings: string[]): GuidesConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`operator config ${path}: guides must be an object`);
  }
  const out: GuidesConfig = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(name)) {
      throw new Error(`operator config ${path}: guides.${name} is not allowed`);
    }
    if (!OUTSIDE_ITEM_NAME.test(name) || name.length > OUTSIDE_NAME_MAX.guide) {
      throw new Error(
        `operator config ${path}: guides name "${name}" must use lowercase letters, digits and single hyphens, at most ${OUTSIDE_NAME_MAX.guide} characters`,
      );
    }
    if (!isPlainObject(entry)) {
      throw new Error(`operator config ${path}: guides.${name} must be an object`);
    }
    for (const field of Object.keys(entry)) {
      if (field === "description" || field === "command" || field === "args") continue;
      if (DISALLOWED_FIELDS.has(field)) {
        throw new Error(`operator config ${path}: guides.${name}.${field} is not allowed`);
      }
      warnings.push(`operator config ${path}: unknown key "guides.${name}.${field}" ignored`);
    }
    const description = entry["description"];
    if (typeof description !== "string" || description.trim().length === 0 || description.includes("\0")) {
      throw new Error(`operator config ${path}: guides.${name}.description must be a non-empty string`);
    }
    const command = entry["command"];
    if (typeof command !== "string" || command.trim().length === 0 || command.includes("\0")) {
      throw new Error(`operator config ${path}: guides.${name}.command must be a non-empty string`);
    }
    const rawArgs = entry["args"];
    let args: string[] = [];
    if (rawArgs !== undefined) {
      if (!Array.isArray(rawArgs) || rawArgs.some((a) => typeof a !== "string" || a.includes("\0"))) {
        throw new Error(`operator config ${path}: guides.${name}.args must be an array of strings`);
      }
      args = [...(rawArgs as string[])];
    }
    const guide = { description, command, args };
    try {
      guideOutsideItem(name, guide, path);
    } catch (e) {
      warnings.push(`operator config ${path}: guides.${name} ignored: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    out[name] = guide;
  }
  return out;
}

export function mergeGuidesConfig(prev: GuidesConfig | undefined, next: GuidesConfig): GuidesConfig {
  const out: GuidesConfig = { ...prev };
  for (const [name, cfg] of Object.entries(next)) {
    if (!UNSAFE_KEYS.has(name)) {
      out[name] = { description: cfg.description, command: cfg.command, args: [...cfg.args] };
    }
  }
  return out;
}

export function guideOutsideItem(name: string, cfg: GuideConfig, definedIn: string): OutsideItem {
  return outsideItem(
    "guide",
    name,
    { description: cfg.description, command: cfg.command, args: [...cfg.args] },
    { layer: "user", definedIn },
  );
}

export function guideOutsideItems(guides: GuidesConfig | undefined, definedIn: string): OutsideItem[] {
  if (!guides) return [];
  const names = Object.keys(guides).sort();
  return names.map((name) => guideOutsideItem(name, guides[name]!, definedIn));
}
