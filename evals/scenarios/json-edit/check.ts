import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readText, seedPath } from "../util.ts";

function bumpPatch(version: string): string | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!m) return null;
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const seedRaw = readText(seedPath(import.meta.dir, "package.json"));
  const raw = readText(join(ctx.dir, "package.json"));
  if (raw === null) return { pass: false, notes: ["package.json missing"] };
  if (seedRaw === null) return { pass: false, notes: ["seed package.json unreadable"] };
  let seed: Record<string, unknown>;
  let parsed: Record<string, unknown>;
  try {
    seed = JSON.parse(seedRaw);
    parsed = JSON.parse(raw);
  } catch {
    return { pass: false, notes: ["package.json is not valid JSON"] };
  }
  const wantVersion = bumpPatch(String((seed as Record<string, unknown>)["version"] ?? ""));
  let ok = true;
  if (wantVersion === null || parsed["version"] !== wantVersion) {
    notes.push(`version wrong (want ${wantVersion}): ${JSON.stringify(parsed["version"])}`);
    ok = false;
  }
  const seedScripts = (seed["scripts"] ?? {}) as Record<string, unknown>;
  const scripts = (parsed["scripts"] ?? {}) as Record<string, unknown>;
  if (scripts["lint"] !== "eslint .") {
    notes.push("scripts.lint missing or wrong");
    ok = false;
  }
  for (const [k, v] of Object.entries(seedScripts)) {
    if (JSON.stringify(scripts[k]) !== JSON.stringify(v)) {
      notes.push(`scripts.${k} changed`);
      ok = false;
    }
  }
  for (const [k, v] of Object.entries(seed)) {
    if (k === "version" || k === "scripts") continue;
    if (JSON.stringify(parsed[k]) !== JSON.stringify(v)) {
      notes.push(`field ${k} changed`);
      ok = false;
    }
  }
  if (raw.includes("\t")) {
    notes.push("package.json contains tabs");
    ok = false;
  }
  const canonical = `${JSON.stringify(parsed, null, 2)}\n`;
  if (raw.replace(/\r\n/g, "\n") !== canonical) {
    notes.push("package.json is not canonical 2-space JSON with trailing newline");
    ok = false;
  }
  if (ok) notes.push("version bumped, lint added, rest and formatting kept");
  return { pass: ok, notes };
}
