// RFC 8785 (JSON Canonicalization Scheme) for the JSON values the harness hashes and locks:
// object keys sorted by UTF-16 code units, no whitespace, ECMAScript number and string
// serialization (which is what JSON.stringify already emits for finite numbers and strings).

export function canonicalJson(value: unknown): string {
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
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      const rec = value as Record<string, unknown>;
      const keys = Object.keys(rec)
        .filter((k) => rec[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`JCS: unsupported value of type ${typeof value}`);
  }
}
