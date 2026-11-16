export function deepFreeze<T>(v: T, seen = new Set<object>()): T {
  if (v !== null && (typeof v === "object" || typeof v === "function")) {
    if (seen.has(v as object)) return v;
    seen.add(v as object);
    for (const k of Object.getOwnPropertyNames(v)) {
      deepFreeze((v as Record<string, unknown>)[k], seen);
    }
    Object.freeze(v);
  }
  return v;
}
