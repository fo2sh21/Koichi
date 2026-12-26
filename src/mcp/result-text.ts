import { stripTerminalEscapes } from "../core/scrub.ts";
import type { McpCallResult } from "./types.ts";

const META_FIELD_MAX = 200;

function shortLabel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = stripTerminalEscapes(value).replace(/[\r\n\t\0]+/g, " ").trim();
  if (cleaned.length === 0) return fallback;
  return cleaned.length > META_FIELD_MAX ? `${cleaned.slice(0, META_FIELD_MAX)}…` : cleaned;
}

function base64ByteLength(data: unknown): number {
  if (typeof data !== "string") return 0;
  let len = 0;
  for (let i = 0; i < data.length; i++) {
    const ch = data.charCodeAt(i);
    if (ch !== 0x20 && ch !== 0x0a && ch !== 0x0d && ch !== 0x09) len++;
  }
  if (len === 0) return 0;
  const trimmed = data.trimEnd();
  let padding = 0;
  if (trimmed.endsWith("==")) padding = 2;
  else if (trimmed.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function formatSize(bytes: number): string {
  if (bytes === 1) return "1 byte";
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function describeBlock(block: Record<string, unknown>): string {
  const type = block["type"];
  if (type === "image") {
    const mime = shortLabel(block["mimeType"], "unknown type");
    const size = formatSize(base64ByteLength(block["data"]));
    return `[image: ${mime}, ${size}]`;
  }
  if (type === "audio") {
    const mime = shortLabel(block["mimeType"], "unknown type");
    const size = formatSize(base64ByteLength(block["data"]));
    return `[audio: ${mime}, ${size}]`;
  }
  if (type === "resource_link") {
    const uri = shortLabel(block["uri"], "unnamed");
    const mime = shortLabel(block["mimeType"], "unknown type");
    const rawSize = block["size"];
    const sizePart = typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize >= 0
      ? `, ${formatSize(Math.floor(rawSize))}`
      : "";
    return `[resource link: ${uri}, ${mime}${sizePart}]`;
  }
  if (type === "resource") {
    const res = block["resource"];
    if (typeof res !== "object" || res === null || Array.isArray(res)) {
      return "[embedded resource: unknown type, 0 bytes]";
    }
    const r = res as Record<string, unknown>;
    if (typeof r["blob"] === "string") {
      const mime = shortLabel(r["mimeType"], "application/octet-stream");
      const size = formatSize(base64ByteLength(r["blob"]));
      return `[embedded resource: ${mime}, ${size}]`;
    }
    if (typeof r["text"] === "string") {
      const mime = shortLabel(r["mimeType"], "text/plain");
      const size = formatSize(Buffer.byteLength(r["text"], "utf8"));
      return `[embedded resource: ${mime}, ${size}]`;
    }
    const mime = shortLabel(r["mimeType"], "unknown type");
    return `[embedded resource: ${mime}, 0 bytes]`;
  }
  return `[${shortLabel(type, "unknown")} content]`;
}

function embeddedText(block: Record<string, unknown>): string | null {
  if (block["type"] !== "resource") return null;
  const resource = block["resource"] as { text?: unknown; blob?: unknown } | null | undefined;
  return typeof resource?.text === "string" && typeof resource.blob !== "string" ? resource.text : null;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "[unserializable structured content]";
  }
}

export function resultText(result: unknown): McpCallResult {
  const obj = typeof result === "object" && result !== null && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
  const isError = Boolean(obj["isError"]);
  const content = Array.isArray(obj["content"]) ? obj["content"] : [];

  const parts: string[] = [];
  let hasText = false;

  for (const item of content) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const block = item as Record<string, unknown>;
    const embedded = embeddedText(block);
    if (block["type"] === "text" && typeof block["text"] === "string") {
      const text = stripTerminalEscapes(block["text"]);
      parts.push(text);
      if (text.length > 0) hasText = true;
    } else if (embedded !== null) {
      const text = stripTerminalEscapes(embedded);
      parts.push(describeBlock(block), text);
      if (text.length > 0) hasText = true;
    } else {
      parts.push(describeBlock(block));
    }
  }

  if (!hasText && obj["structuredContent"] !== undefined) {
    const json = stripTerminalEscapes(safeJson(obj["structuredContent"]));
    if (json.length > 0) parts.push(json);
  }

  return { text: stripTerminalEscapes(parts.join("\n")), isError };
}

export function resourceResultText(result: unknown): McpCallResult {
  const obj = typeof result === "object" && result !== null && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
  const contents = Array.isArray(obj["contents"]) ? obj["contents"] : [];
  const parts: string[] = [];

  for (const item of contents) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry["text"] === "string") {
      parts.push(stripTerminalEscapes(entry["text"]));
    } else if (typeof entry["blob"] === "string") {
      const mime = shortLabel(entry["mimeType"], "application/octet-stream");
      const size = formatSize(base64ByteLength(entry["blob"]));
      parts.push(`[binary resource: ${mime}, ${size}]`);
    }
  }

  return { text: stripTerminalEscapes(parts.join("\n")), isError: false };
}
