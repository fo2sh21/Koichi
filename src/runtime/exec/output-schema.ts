import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

export interface OutputSchema {
  readonly schema: Record<string, unknown>;
}

export type OutputCheck = { ok: true; value: unknown } | { ok: false; errors: string[] };

const MAX_SCHEMA_BYTES = 256 * 1024;

const validators = new WeakMap<Record<string, unknown>, z.ZodType>();

function validatorFor(s: OutputSchema): z.ZodType {
  const cached = validators.get(s.schema);
  if (cached) return cached;
  return z.fromJSONSchema(s.schema as never);
}

export function loadOutputSchema(path: string): OutputSchema {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    throw new Error(`output schema file not found: ${path}`);
  }
  if (size > MAX_SCHEMA_BYTES) {
    throw new Error(`output schema file exceeds 256 KiB: ${path}`);
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") {
      throw new Error(`output schema file not found: ${path}`);
    }
    throw e;
  }
  if (new TextEncoder().encode(raw).length > MAX_SCHEMA_BYTES) {
    throw new Error(`output schema file exceeds 256 KiB: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`output schema file is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`output schema must be a JSON object: ${path}`);
  }
  const schema = parsed as Record<string, unknown>;
  let validator: z.ZodType;
  try {
    validator = z.fromJSONSchema(schema as never);
  } catch (e) {
    throw new Error(`output schema is not a valid JSON Schema: ${(e as Error).message}`);
  }
  validators.set(schema, validator);
  return { schema };
}

export function outputSchemaInstruction(s: OutputSchema): string {
  return `Answer with only one JSON value matching this schema, and no prose: ${JSON.stringify(s.schema)}`;
}

function singleFenceBody(text: string): string | null {
  const multi = text.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```[ \t]*$/);
  if (multi) {
    const inner = multi[1];
    if (inner.includes("```")) return null;
    return inner;
  }
  const single = text.match(/^```(?:json)?[ \t]+([\s\S]*?)[ \t]*```[ \t]*$/);
  if (single) {
    const inner = single[1];
    if (inner.includes("```")) return null;
    return inner;
  }
  return null;
}

export function checkFinalAnswer(s: OutputSchema, text: string): OutputCheck {
  const trimmed = text.trim();
  const body = singleFenceBody(trimmed) ?? trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (e) {
    return { ok: false, errors: [`final answer is not valid JSON: ${(e as Error).message}`] };
  }
  let validator: z.ZodType;
  try {
    validator = validatorFor(s);
  } catch (e) {
    return { ok: false, errors: [`output schema is not a valid JSON Schema: ${(e as Error).message}`] };
  }
  const result = validator.safeParse(parsed);
  if (result.success) return { ok: true, value: result.data };
  const errors = result.error.issues.map((issue) => {
    const path = issue.path.map((segment) => String(segment)).join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  if (errors.length === 0) return { ok: false, errors: ["final answer does not match the output schema"] };
  return { ok: false, errors };
}
