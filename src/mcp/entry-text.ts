import { headerSecretParts, urlSecretValues } from "../outside/masked-values.ts";
import { fillReferences, referencedVariables } from "../outside/item.ts";
import type { McpRemembered, McpResourceInfo, McpServerEntry, McpToolDefinition, McpToolHints } from "./types.ts";

const MIN_MASK_CHARS = 4;
const REDACTED_VALUE = "[REDACTED:VALUE]";
const REFERENCE_PART = /(\$\{[^}]*\})/;
const REFERENCE_ONLY = /^\$\{[^}]*\}$/;

function encodeForms(value: string, minChars: number): string[] {
  const percent = encodeURIComponent(value);
  const base64 = Buffer.from(value, "utf8").toString("base64");
  const forms = new Set([value, base64, Buffer.from(value, "utf8").toString("base64url"), percent, encodeURI(value)]);
  forms.add(base64.replace(/=+$/, ""));
  forms.add(percent.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  forms.add(new URLSearchParams([["x", value]]).toString().slice(2));
  for (const form of [...forms]) if (form.endsWith("=")) forms.add(form.replace(/=+$/, ""));
  return [...forms].filter((form) => form.length >= minChars);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function addTemplateValues(raw: string, source: Readonly<Record<string, string | undefined>>, add: (value: string | undefined) => void): string | undefined {
  for (const part of raw.split(REFERENCE_PART)) {
    if (part.length > 0 && !REFERENCE_ONLY.test(part)) add(part);
  }
  for (const name of referencedVariables(raw)) {
    add(Object.hasOwn(source, name) ? source[name] : undefined);
  }
  try {
    const filled = fillReferences(raw, source);
    add(filled);
    return filled;
  } catch {
    return undefined;
  }
}

function addUrlSecretValues(url: string, add: (value: string | undefined) => void): void {
  for (const value of urlSecretValues(url)) add(value);
}

function addHeaderTemplate(
  raw: string,
  source: Readonly<Record<string, string | undefined>>,
  add: (value: string | undefined) => void,
  headerName: string,
): void {
  const scheme = /^([A-Za-z][\w-]*)\s/.exec(raw)?.[1];
  for (const part of raw.split(REFERENCE_PART)) {
    if (part.length === 0 || REFERENCE_ONLY.test(part)) continue;
    const trimmed = part.trim();
    if (trimmed.length === 0 || trimmed === scheme) continue;
    add(part);
    for (const piece of headerSecretParts(trimmed, headerName)) {
      add(piece);
      add(piece.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
    }
  }
  for (const variable of referencedVariables(raw)) {
    add(Object.hasOwn(source, variable) ? source[variable] : undefined);
  }
}

/** Masks this server's own configured env, header and url query values (literal, referenced and composed). */
export function mcpEntryMasker(
  entry: McpServerEntry,
  source: Readonly<Record<string, string | undefined>> = process.env,
  minChars = MIN_MASK_CHARS,
): (text: string) => string {
  const values = new Set<string>();
  const add = (value: string | undefined): void => {
    if (typeof value === "string" && [...value].length >= minChars) values.add(value);
  };
  for (const raw of Object.values(entry.item.env)) {
    addTemplateValues(raw, source, add);
  }
  for (const [name, raw] of Object.entries(entry.item.headers)) {
    addHeaderTemplate(raw, source, add, name);
    let filled: string | undefined;
    try {
      filled = fillReferences(raw, source);
    } catch {}
    if (filled !== undefined) {
      add(filled);
      for (const part of headerSecretParts(filled, name)) add(part);
    }
  }
  if (entry.item.run.type === "http") addUrlSecretValues(entry.item.run.url, add);
  const forms = new Set<string>();
  for (const value of values) for (const form of encodeForms(value, minChars)) forms.add(form);
  if (forms.size === 0) return (text) => text;
  const pattern = [...forms].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  const re = new RegExp(pattern, "g");
  return (text) => text.replace(re, REDACTED_VALUE);
}

function maskJson(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((item) => maskJson(item, mask));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    Object.defineProperty(out, mask(key), { value: maskJson(child, mask), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function maskDefinition(def: McpToolDefinition, mask: (text: string) => string): McpToolDefinition {
  return {
    ...def,
    name: mask(def.name),
    description: mask(def.description),
    inputSchema: maskJson(def.inputSchema, mask) as Record<string, unknown>,
    ...(def.hints ? { hints: maskJson(def.hints, mask) as McpToolHints } : {}),
  };
}

/** A display copy of a remembered server listing with that server's env values masked positionally. */
export function maskRememberedForDisplay(remembered: McpRemembered, mask: (text: string) => string): McpRemembered {
  return {
    ...remembered,
    ...(remembered.guide !== undefined ? { guide: mask(remembered.guide) } : {}),
    tools: remembered.tools.map((tool) => ({
      ...tool,
      definition: maskDefinition(tool.definition, mask),
      ...(tool.reason !== undefined ? { reason: mask(tool.reason) } : {}),
      ...(tool.previous !== undefined ? { previous: maskDefinition(tool.previous, mask) } : {}),
    })),
    resources: remembered.resources.map((resource): McpResourceInfo => ({
      ...resource,
      uri: mask(resource.uri),
      name: mask(resource.name),
      ...(resource.description !== undefined ? { description: mask(resource.description) } : {}),
      ...(resource.mimeType !== undefined ? { mimeType: mask(resource.mimeType) } : {}),
    })),
  };
}
