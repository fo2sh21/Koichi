import { z } from "zod";
import { escapeMarkers } from "../context/markers.ts";
import { scrubSecrets } from "../core/event-log.ts";
import { safeFetch, validateFetchUrl, type SafeFetchOptions, type SafeFetchResult } from "../net/ssrf.ts";
import { deriveValidate, type ToolDef } from "./contracts.ts";

const DEFAULT_MAX_CHARS = 20_000;
const DEFAULT_TIMEOUT_SECONDS = 15;
const CLOSING_DELIMITER = "</untrusted-web-content>";

export const webFetchInputSchema = z.strictObject({
  url: z.string().min(1).max(2048),
  maxChars: z.number().int().positive().max(100_000).optional(),
  timeoutSeconds: z.number().int().positive().max(60).optional(),
});

export interface WebFetchDeps {
  fetch?: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResult>;
  lookup?: SafeFetchOptions["lookup"];
  request?: SafeFetchOptions["request"];
}

export interface WebFetchResult {
  url: string;
  status: number;
  contentType: string;
  content: string;
  truncated: boolean;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith("#")) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity] ?? full;
  });
}

export function htmlToText(html: string): string {
  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?(?:p|div|br|li|h[1-6]|tr)\b[^>]*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(stripped)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function classifyMime(contentType: string): "html" | "text" | "binary" {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (
    mime === "" ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime.endsWith("+json") ||
    mime === "application/xml" ||
    mime.endsWith("+xml") ||
    mime === "application/javascript" ||
    mime === "application/x-www-form-urlencoded"
  ) {
    return "text";
  }
  return "binary";
}

function trimSurrogate(text: string): string {
  if (text.length === 0) return text;
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

function escapeAttrUrl(url: string): string {
  return escapeMarkers(url).replace(/["\r\n<>]/g, (ch) => {
    if (ch === '"') return "&quot;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    return "";
  });
}

export function foldWebFetch(result: unknown, maxChars: number): unknown {
  if (typeof result !== "object" || result === null) return result;
  const rec = result as Record<string, unknown>;
  if (typeof rec.content !== "string") return result;
  if (rec.content.length <= maxChars) return result;
  if (maxChars <= 0) return { ...rec, content: "", truncated: true };

  if (rec.content.endsWith(CLOSING_DELIMITER)) {
    const closing = rec.content.endsWith(`\n${CLOSING_DELIMITER}`) ? `\n${CLOSING_DELIMITER}` : CLOSING_DELIMITER;
    if (maxChars <= closing.length) {
      return { ...rec, content: CLOSING_DELIMITER.slice(0, maxChars), truncated: true };
    }
    const budget = maxChars - closing.length;
    const head = trimSurrogate(rec.content.slice(0, budget));
    return { ...rec, content: `${head}${closing}`, truncated: true };
  }

  return { ...rec, content: trimSurrogate(rec.content.slice(0, maxChars)), truncated: true };
}

export function createWebFetchTool(deps?: WebFetchDeps): ToolDef {
  const fetchImpl = deps?.fetch ?? safeFetch;

  return {
    name: "web_fetch",
    version: "1.0.0",
    description: "Fetch a web page over HTTP/HTTPS and return cleaned text.",
    inputSchema: webFetchInputSchema,
    schemaVersion: 1,
    tier: "network",
    effectClass: "network_call",
    reversibility: "reversible",
    concurrency: "parallel",
    taintsOutput: true,
    classifyRange: ["network_call"],
    classify: (args) => {
      const rec = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
      const raw = typeof rec.url === "string" ? rec.url : "";
      const v = validateFetchUrl(raw);
      if (!v.ok) throw new Error(v.reason);
      return {
        effectClass: "network_call",
        readOnly: true,
        grantKey: `web_fetch:${v.url.hostname.toLowerCase()}`,
        outsideWrite: false,
        runsProjectCode: false,
      };
    },
    validate: deriveValidate(webFetchInputSchema, (args) => {
      if (typeof args !== "object" || args === null) return "args must be an object";
      const raw = (args as Record<string, unknown>).url;
      const v = validateFetchUrl(typeof raw === "string" ? raw : "");
      return v.ok ? null : v.reason;
    }),
    run: async (args): Promise<WebFetchResult> => {
      const parsed = webFetchInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new Error(parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; "));
      }
      const { url, maxChars = DEFAULT_MAX_CHARS, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = parsed.data;
      const validated = validateFetchUrl(url);
      if (!validated.ok) throw new Error(validated.reason);

      const res = await fetchImpl(url, {
        timeoutMs: timeoutSeconds * 1000,
        ...(deps?.lookup ? { lookup: deps.lookup } : {}),
        ...(deps?.request ? { request: deps.request } : {}),
      });

      const kind = classifyMime(res.contentType);
      if (kind === "binary") {
        const mime = res.contentType.split(";")[0]?.trim() || "unknown";
        throw new Error(`unsupported binary content type: ${mime}`);
      }
      if (res.body.includes(0)) {
        throw new Error("binary response body refused: NUL byte detected");
      }

      const decoded = res.body.toString("utf8");
      const rawText = kind === "html" ? htmlToText(decoded) : decoded;
      const scrubbed = scrubSecrets(rawText) as string;
      const bodyTruncated = scrubbed.length > maxChars;
      const sliced = bodyTruncated ? trimSurrogate(scrubbed.slice(0, maxChars)) : scrubbed;
      const safeBody = escapeMarkers(sliced).replace(/<(\/?untrusted-web-content)/gi, "&lt;$1");
      const safeUrl = escapeAttrUrl(res.url);

      return {
        url: res.url,
        status: res.status,
        contentType: res.contentType,
        content: `<untrusted-web-content url="${safeUrl}">\n${safeBody}\n</untrusted-web-content>`,
        truncated: res.truncated || bodyTruncated,
      };
    },
    fold: (result, maxChars) => foldWebFetch(result, maxChars),
  };
}

export const webFetchTool: ToolDef = createWebFetchTool();
