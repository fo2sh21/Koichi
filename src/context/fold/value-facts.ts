import { isJsonSecretFieldName, isSecretEnvName } from "../../core/scrub.ts";

export function valueFactCands(output: string): { fact: string; pos: number }[] {
  if (!output) return [];
  const re = /(?<![A-Za-z0-9_./\\-])([A-Za-z_][A-Za-z0-9_.\-]*)\s*[=:]\s*(-?\d+(?:\.\d+)?(?:[A-Za-z]+|%)?)(?=$|\s|[,;)\]}\"'"]|\.(?!\w))/g;
  const found: { key: string; value: string; pos: number }[] = [];
  for (const m of output.matchAll(re)) found.push({ key: m[1]!, value: m[2]!, pos: m.index ?? 0 });
  const counts = new Map<string, number>();
  for (const f of found) counts.set(f.key, (counts.get(f.key) ?? 0) + 1);
  return found
    .filter((f) => counts.get(f.key) === 1)
    .filter((f) => !(isSecretEnvName(f.key) || isJsonSecretFieldName(f.key)))
    .map((f) => ({ fact: `${f.key}=${f.value}`, pos: f.pos }));
}

export function valueFacts(output: string, max = 8): string[] {
  if (!output || max <= 0) return [];
  return valueFactCands(output)
    .slice(0, max)
    .map((c) => c.fact);
}
