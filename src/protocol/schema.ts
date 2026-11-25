import { z } from "zod";
import { ERROR_CODES } from "./errors.ts";
import { REGISTRY } from "./registry.ts";
import { PROTOCOL_VERSION } from "./version.ts";

export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (key === "$schema") continue;
      out[key] = sortKeysDeep(record[key]);
    }
    return out;
  }
  return value;
}

export function buildProtocolSchema(): Record<string, unknown> {
  const methods: Record<string, unknown> = {};
  for (const name of Object.keys(REGISTRY).sort()) {
    const entry = REGISTRY[name]!;
    const def: Record<string, unknown> = {
      direction: entry.direction,
      params: sortKeysDeep(z.toJSONSchema(entry.params)),
    };
    if (entry.result !== undefined) {
      def["result"] = sortKeysDeep(z.toJSONSchema(entry.result));
    }
    methods[name] = def;
  }
  return {
    errors: { ...ERROR_CODES },
    methods,
    protocolVersion: PROTOCOL_VERSION,
  };
}

export function protocolSchemaJson(): string {
  return JSON.stringify(sortKeysDeep(buildProtocolSchema()), null, 2) + "\n";
}
