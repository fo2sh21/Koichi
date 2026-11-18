// RFC 8785: registry hashes and wire goldens depend on these exact bytes.

function encode(value: unknown, cache?: WeakMap<object, string>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new Error("JCS: non-finite number");
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      const hit = cache ? cache.get(value) : undefined;
      if (hit !== undefined) return hit;
      let out: string;
      if (Array.isArray(value)) {
        out = `[${value.map((item) => encode(item, cache)).join(",")}]`;
      } else {
        const rec = value as Record<string, unknown>;
        const keys = Object.keys(rec)
          .filter((k) => rec[k] !== undefined)
          .sort();
        const parts = new Array<string>(keys.length);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          parts[i] = `${JSON.stringify(k)}:${encode(rec[k], cache)}`;
        }
        out = `{${parts.join(",")}}`;
      }
      if (cache) cache.set(value, out);
      return out;
    }
    default:
      throw new Error(`JCS: unsupported value of type ${typeof value}`);
  }
}

export function canonicalJson(value: unknown): string {
  return encode(value);
}

export function canonicalJsonCached(value: unknown, cache: WeakMap<object, string>): string {
  return encode(value, cache);
}
