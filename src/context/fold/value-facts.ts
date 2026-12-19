import { isJsonSecretFieldName, isSecretEnvName } from "../../core/scrub.ts";

const SECRET_NAME_HINTS = ["authorization", "bearer", "cookie", "credential", "private_key"] as const;

export function isSecretFactName(name: string): boolean {
  const clean = name.replace(/\p{Cf}/gu, "");
  const norm = clean.replace(/[ ./-]/g, "_");
  if (isSecretEnvName(norm) || isJsonSecretFieldName(norm)) return true;
  const lower = norm.toLowerCase();
  if (SECRET_NAME_HINTS.some((h) => lower.includes(h))) return true;
  const flat = lower.replace(/_/g, "");
  if (flat.includes("privatekey")) return true;
  if (flat.endsWith("secretkey") || flat.endsWith("accesskey")) return true;
  return false;
}

const SKIP_LINE_RE = /^\s*(?:\d+ \||(?:Expected|Received):)/;

export function valueFactCands(output: string): { fact: string; pos: number }[] {
  if (!output) return [];
  const re = /(?<![A-Za-z0-9_.\x2F\\-]|\p{Cf})([A-Za-z_](?:[A-Za-z0-9_.-]|\p{Cf})*)\s*[=:]\s*(-?\d+(?:\.\d+)?(?:[A-Za-z]+|%)?)(?=$|\s|[,;)\]}"']|\.(?!\w))/gu;
  const found: { key: string; value: string; pos: number }[] = [];
  let offset = 0;
  for (const line of output.split("\n")) {
    const start = offset;
    offset += line.length + 1;
    if (SKIP_LINE_RE.test(line) || line.includes("[output spilled:")) continue;
    for (const m of line.matchAll(re)) found.push({ key: m[1]!, value: m[2]!, pos: start + (m.index ?? 0) });
  }
  const counts = new Map<string, number>();
  for (const f of found) counts.set(f.key, (counts.get(f.key) ?? 0) + 1);
  return found
    .filter((f) => counts.get(f.key) === 1)
    .filter((f) => !isSecretFactName(f.key))
    .map((f) => ({ fact: `${f.key}=${f.value}`, pos: f.pos }));
}

export function valueFacts(output: string, max = 8): string[] {
  if (!output || max <= 0) return [];
  return valueFactCands(output)
    .slice(0, max)
    .map((c) => c.fact);
}
