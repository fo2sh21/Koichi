import { isJsonSecretFieldName, isSecretEnvName } from "../../core/scrub.ts";

const SECRET_NAME_HINTS = ["authorization", "bearer", "cookie", "credential", "private_key"] as const;

export function isSecretFactName(name: string): boolean {
  const norm = name.replace(/[ \-]/g, "_");
  if (isSecretEnvName(norm) || isJsonSecretFieldName(norm)) return true;
  const lower = name.toLowerCase();
  return SECRET_NAME_HINTS.some((h) => lower.includes(h));
}

export function valueFactCands(output: string): { fact: string; pos: number }[] {
  if (!output) return [];
  const re = /(?<![A-Za-z0-9_./\\-])([A-Za-z_][A-Za-z0-9_.\-]*)\s*[=:]\s*(-?\d+(?:\.\d+)?(?:[A-Za-z]+|%)?)(?=$|\s|[,;)\]}\"'"]|\.(?!\w))/g;
  const found: { key: string; value: string; pos: number }[] = [];
  for (const m of output.matchAll(re)) found.push({ key: m[1]!, value: m[2]!, pos: m.index ?? 0 });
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
