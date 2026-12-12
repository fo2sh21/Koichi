import { isJsonSecretFieldName, isSecretEnvName } from "../../core/scrub.ts";

export function valueFacts(output: string, max = 8): string[] {
  if (!output || max <= 0) return [];
  const re = /(?<![A-Za-z0-9_./\\-])([A-Za-z_][A-Za-z0-9_.\-]*)\s*[=:]\s*(-?\d+(?:\.\d+)?(?:[A-Za-z]+|%)?)(?=$|\s|[,;)\]}\"'"]|\.(?!\w))/g;
  const found: { key: string; value: string }[] = [];
  for (const m of output.matchAll(re)) found.push({ key: m[1]!, value: m[2]! });
  const counts = new Map<string, number>();
  for (const f of found) counts.set(f.key, (counts.get(f.key) ?? 0) + 1);
  const out: string[] = [];
  for (const f of found) {
    if (counts.get(f.key) !== 1) continue;
    if (isSecretEnvName(f.key) || isJsonSecretFieldName(f.key)) continue;
    out.push(`${f.key}=${f.value}`);
    if (out.length >= max) break;
  }
  return out;
}
