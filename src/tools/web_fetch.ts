import { z } from "zod";
import { escapeMarkers } from "../context/markers.ts";
import { scrubSecrets } from "../core/event-log.ts";
import { containsLoadedSecretOrEncoded } from "../core/scrub.ts";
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

const BLOCK_TAG_RE = /^<\/?(?:p|div|br|li|h[1-6]|tr)\b[^>]*\/?>$/i;

function asciiLower(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function isTagWord(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || code === 95 || (code >= 97 && code <= 122)
  );
}

function matchTagName(html: string, pos: number, name: string): boolean {
  if (pos + name.length > html.length) return false;
  for (let k = 0; k < name.length; k++) {
    if (asciiLower(html.charCodeAt(pos + k)) !== name.charCodeAt(k)) return false;
  }
  return true;
}

function blockCloseEnd(html: string, from: number, name: string): number {
  let open = html.indexOf("</", from);
  while (open !== -1) {
    if (matchTagName(html, open + 2, name)) {
      let k = open + 2 + name.length;
      while (k < html.length && /\s/.test(html[k] as string)) k++;
      if (html[k] === ">") return k + 1;
    }
    open = html.indexOf("</", open + 2);
  }
  return -1;
}

function stripTags(html: string): string {
  const out: string[] = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) out.push(html.slice(i, lt));
    const c = asciiLower(html.charCodeAt(lt + 1));
    if (!((c >= 97 && c <= 122) || c === 47 || c === 33 || c === 63)) {
      out.push("<");
      i = lt + 1;
      continue;
    }
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    let block = "";
    if (matchTagName(html, lt + 1, "script") && !isTagWord(html.charCodeAt(lt + 7))) block = "script";
    else if (matchTagName(html, lt + 1, "style") && !isTagWord(html.charCodeAt(lt + 6))) block = "style";
    else if (matchTagName(html, lt + 1, "noscript") && !isTagWord(html.charCodeAt(lt + 9)))
      block = "noscript";
    if (block !== "") {
      const gt = html.indexOf(">", lt + 1);
      if (gt === -1) break;
      const next = blockCloseEnd(html, gt + 1, block);
      if (next === -1) break;
      i = next;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;
    if (gt === lt + 1) out.push("<>");
    else if (BLOCK_TAG_RE.test(html.slice(lt, gt + 1))) out.push("\n");
    i = gt + 1;
  }
  return out.join("");
}

export function htmlToText(html: string): string {
  return decodeHtmlEntities(stripTags(html))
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
      if (containsLoadedSecretOrEncoded(url)) {
        throw new Error("web_fetch refused: URL contains a secret value");
      }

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
      const scrubbedUrl = scrubSecrets(res.url) as string;
      const safeUrl = escapeAttrUrl(scrubbedUrl);

      return {
        url: scrubbedUrl,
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
