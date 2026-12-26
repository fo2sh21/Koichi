export type SingleFlagResult =
  | { ok: true; value: string | undefined }
  | { ok: false; reason: "duplicate" | "missing_value"; message: string };

export function parseSingleFlag(argv: readonly string[], name: string, startIndex = 0): SingleFlagResult {
  let value: string | undefined;
  let seen = false;
  const prefix = `${name}=`;
  for (let i = startIndex; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a === name) {
      if (seen) {
        return { ok: false, reason: "duplicate", message: `${name} may only be given once` };
      }
      const next = argv[i + 1];
      if (next === undefined || next.length === 0 || next.startsWith("--")) {
        return { ok: false, reason: "missing_value", message: `missing value for ${name}` };
      }
      seen = true;
      value = next;
      i++;
      continue;
    }
    if (a.startsWith(prefix)) {
      if (seen) {
        return { ok: false, reason: "duplicate", message: `${name} may only be given once` };
      }
      const v = a.slice(prefix.length);
      if (v.length === 0) {
        return { ok: false, reason: "missing_value", message: `missing value for ${name}` };
      }
      seen = true;
      value = v;
    }
  }
  return { ok: true, value };
}

export function requireSingleFlag(argv: readonly string[], name: string, startIndex = 0): string | undefined {
  const res = parseSingleFlag(argv, name, startIndex);
  if (!res.ok) throw new Error(res.message);
  return res.value;
}

export function withoutFlags(argv: readonly string[], names: readonly string[]): string[] {
  const set = new Set(names);
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (set.has(a)) {
      const next = argv[i + 1];
      if (next !== undefined && next.length > 0 && !next.startsWith("--")) i++;
      continue;
    }
    if (names.some((n) => a.startsWith(`${n}=`))) continue;
    out.push(a);
  }
  return out;
}
