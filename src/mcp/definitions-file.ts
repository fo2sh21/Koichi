import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { sha256Hex, writeTmpThenRename } from "../core/state-dir.ts";
import type { McpToolDefinition } from "./types.ts";

export const MAX_DEFINITION_FILE_BYTES = 5 * 1024 * 1024;

const SERVER_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

const HintsSchema = z.object({
  title: z.string().optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});

const DefinitionSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  hints: HintsSchema.optional(),
});

const ToolStateSchema = z.object({
  definition: DefinitionSchema,
  defHash: Hash,
  status: z.enum(["on", "unchecked", "off"]),
  reason: z.string().optional(),
  previous: DefinitionSchema.optional(),
  textChecked: z.boolean(),
  acceptedByPerson: z.boolean().optional(),
});

const ResourceSchema = z.object({
  uri: z.string(),
  name: z.string(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
  template: z.boolean().optional(),
});

const RememberedSchema = z.object({
  server: z.string(),
  itemHash: z.string().min(1),
  protocol: z.enum(["2026-07-28", "legacy"]),
  guide: z.string().optional(),
  tools: z.array(ToolStateSchema),
  resources: z.array(ResourceSchema),
  at: z.string(),
});

const OnRecordSchema = z.object({
  hash: Hash,
  textChecked: z.boolean(),
  acceptedByPerson: z.boolean().optional(),
  seq: z.number().int().optional(),
});
const OffRecordSchema = z.object({
  hash: Hash,
  reason: z.string(),
  textChecked: z.boolean(),
  acceptedByPerson: z.boolean().optional(),
  seq: z.number().int().optional(),
});
const MetaSchema = z.object({
  tool: z.string(),
  on: z.array(OnRecordSchema),
  off: z.array(OffRecordSchema),
  lastOn: DefinitionSchema.optional(),
});

const StoredItemSchema = z.object({ remembered: RememberedSchema, meta: z.array(MetaSchema) });
const FileSchema = z.object({ version: z.literal(1), items: z.array(StoredItemSchema) });

export type ToolMeta = z.infer<typeof MetaSchema>;
export type StoredItem = z.infer<typeof StoredItemSchema>;
export type FileState = z.infer<typeof FileSchema>;

export type DefinitionFileRead =
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "ok"; state: FileState };

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const text = JSON.stringify(value);
    return text === undefined ? "null" : text;
  }
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object)
    .filter((key) => {
      const item = object[key];
      return typeof item !== "undefined" && typeof item !== "function" && typeof item !== "symbol";
    })
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

export function definitionHash(def: Pick<McpToolDefinition, "name" | "description" | "inputSchema" | "hints">): string {
  const payload: Record<string, unknown> = { name: def.name, description: def.description, inputSchema: def.inputSchema };
  if (def.hints !== undefined) payload.hints = def.hints;
  return sha256Hex(canonicalJson(payload));
}

export function mcpDefinitionsDir(stateDir: string): string {
  return join(stateDir, "mcp", "definitions");
}

export function serverDefinitionPath(stateDir: string, server: string): string | null {
  if (!SERVER_FILE_NAME.test(server)) return null;
  return join(mcpDefinitionsDir(stateDir), `${server}.json`);
}

export function definitionFilePath(stateDir: string, server: string): string {
  const path = serverDefinitionPath(stateDir, server);
  if (!path) throw new Error("the server name is not valid");
  return path;
}

export function readDefinitionFile(path: string): DefinitionFileRead {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_DEFINITION_FILE_BYTES) return { kind: "unreadable" };
  let raw: unknown;
  try {
    const bytes = readFileSync(path);
    if (bytes.byteLength > MAX_DEFINITION_FILE_BYTES) return { kind: "unreadable" };
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { kind: "unreadable" };
  }
  const parsed = FileSchema.safeParse(raw);
  return parsed.success ? { kind: "ok", state: parsed.data } : { kind: "unreadable" };
}

export function writeDefinitionFile(path: string, state: FileState): boolean {
  const data = Buffer.from(`${JSON.stringify(state, null, 2)}\n`, "utf8");
  if (data.byteLength > MAX_DEFINITION_FILE_BYTES) return false;
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeTmpThenRename(tmp, path, data, 0o600);
  return true;
}
