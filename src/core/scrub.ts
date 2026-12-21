import { homedir } from "node:os";
import { SECRET_VALUE_PATTERNS } from "../tools/contracts.ts";
import { encodedSecretSpans } from "./scrub-encoded.ts";

const MAX_JSON_SCRUB_BYTES = 1_048_576;
const MIN_LOADED_SECRET_LENGTH = 8;
const ENCODED_VARIANT_MIN_LENGTH = 12;
const DEFAULT_STREAM_TAIL = 128;

const JSON_SECRET_KEY_SUFFIXES = [
  "password",
  "passwd",
  "secret",
  "token",
  "apikey",
  "api_key",
  "access_key",
  "private_key",
  "client_secret",
  "authorization",
  "cookie",
] as const;

const loadedSecrets = new Set<string>();
let maxLoadedSecretLength = 0;

const HOME_DIR = homedir();
const HOME_DIR_LOWER = HOME_DIR ? HOME_DIR.toLowerCase() : "";
const HOME_DIR_FWD_LOWER = HOME_DIR_LOWER.replaceAll("\\", "/");

interface Span {
  start: number;
  end: number;
}

interface ReplacementSpan extends Span {
  replacement: string;
}

export function registerLoadedSecret(value: string): void {
  if (typeof value !== "string" || value.length < MIN_LOADED_SECRET_LENGTH || value.trim().length === 0) return;
  addLoadedSecret(value);
  for (const variant of base64Variants(value)) {
    addLoadedSecret(variant);
  }
  if (value.length >= ENCODED_VARIANT_MIN_LENGTH) {
    for (const variant of hexVariants(value)) {
      addLoadedSecret(variant);
    }
  }
}

function addLoadedSecret(value: string): void {
  if (!loadedSecrets.has(value)) {
    loadedSecrets.add(value);
    if (value.length > maxLoadedSecretLength) {
      maxLoadedSecretLength = value.length;
    }
  }
}

function base64Variants(value: string): string[] {
  const buf = Buffer.from(value, "utf8");
  const standard = buf.toString("base64");
  const urlSafe = buf.toString("base64url");
  const variants = [standard, urlSafe];
  for (const v of [standard, urlSafe]) {
    const unpadded = v.replace(/=+$/, "");
    if (unpadded !== v && !variants.includes(unpadded)) variants.push(unpadded);
  }
  return variants;
}

function hexVariants(value: string): string[] {
  const lower = Buffer.from(value, "utf8").toString("hex");
  const upper = lower.toUpperCase();
  return upper === lower ? [lower] : [lower, upper];
}

export function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    upper === "PASSWORD" ||
    upper.endsWith("_KEY") ||
    upper.endsWith("_TOKEN") ||
    upper.endsWith("_SECRET") ||
    upper.endsWith("_PASSWORD")
  );
}

export function registerEnvSecrets(env: Record<string, string | undefined> = process.env): void {
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string" && isSecretEnvName(name)) {
      registerLoadedSecret(value);
    }
  }
}

registerEnvSecrets();

export function containsLoadedSecret(text: string): boolean {
  for (const secret of loadedSecrets) {
    if (text.includes(secret)) return true;
  }
  return false;
}

const MAX_DECODE_BYTES = 1_048_576;
const DECODE_CHUNK_CHARS = 200_000;
const DECODE_OVERLAP_CHARS = 4_096;

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102)
  );
}

interface DecodedView {
  decoded: string;
  startOf: number[];
  endOf: number[];
}

function percentDecodeMapped(text: string): DecodedView | null {
  if (!text.includes("%")) return null;
  if (text.length > MAX_DECODE_BYTES || Buffer.byteLength(text, "utf8") > MAX_DECODE_BYTES) return null;
  const bytes: number[] = [];
  let decoded = "";
  const startOf: number[] = [];
  const endOf: number[] = [];
  let i = 0;
  const n = text.length;
  let changed = false;
  const pushChunk = (chunk: string, start: number, end: number) => {
    for (let k = 0; k < chunk.length; k++) {
      startOf.push(start);
      endOf.push(end);
    }
    decoded += chunk;
  };
  while (i < n) {
    const c = text.charCodeAt(i)!;
    if (c === 37 && i + 2 < n && isHexDigit(text.charCodeAt(i + 1)!) && isHexDigit(text.charCodeAt(i + 2)!)) {
      const start = i;
      bytes.length = 0;
      while (i + 2 < n && text.charCodeAt(i)! === 37 && isHexDigit(text.charCodeAt(i + 1)!) && isHexDigit(text.charCodeAt(i + 2)!)) {
        bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
        i += 3;
      }
      pushChunk(Buffer.from(bytes).toString("utf8"), start, i);
      changed = true;
    } else {
      pushChunk(text[i]!, i, i + 1);
      i++;
    }
  }
  return changed ? { decoded, startOf, endOf } : null;
}

export function tryPercentDecodeOnce(text: string): string | null {
  return percentDecodeMapped(text)?.decoded ?? null;
}

export function containsLoadedSecretOrEncoded(text: string): boolean {
  if (containsLoadedSecret(text)) return true;
  const decoded = tryPercentDecodeOnce(text);
  return decoded !== null && containsLoadedSecret(decoded);
}

function mergeSpans(spans: Span[]): Span[] {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [spans[0]!];
  for (let i = 1; i < spans.length; i++) {
    const next = spans[i]!;
    const cur = out[out.length - 1]!;
    if (next.start < cur.end) {
      if (next.end > cur.end) cur.end = next.end;
    } else {
      out.push(next);
    }
  }
  return out;
}

function collectDecodedSpans(text: string, base: number, out: Span[]): void {
  for (const s of encodedSecretSpans(text, SECRET_VALUE_PATTERNS, loadedSecrets, MAX_DECODE_BYTES)) {
    out.push({ start: base + s.start, end: base + s.end });
  }
  const view = percentDecodeMapped(text);
  if (view === null) return;
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(view.decoded)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      out.push({ start: base + view.startOf[m.index]!, end: base + view.endOf[m.index + m[0].length - 1]! });
    }
  }
  for (const secret of loadedSecrets) {
    let pos = 0;
    while ((pos = view.decoded.indexOf(secret, pos)) !== -1) {
      const end = pos + secret.length;
      out.push({ start: base + view.startOf[pos]!, end: base + view.endOf[end - 1]! });
      pos = end;
    }
  }
}

function findSecretSpans(text: string, prevIsWord: boolean, chunkLarge = false): Span[] {
  const spans: Span[] = [];
  // Prepending "_" preserves \b behavior across stream chunk cuts without matching any SECRET_VALUE_PATTERNS prefix.
  const probe = prevIsWord ? `_${text}` : text;
  const offset = prevIsWord ? 1 : 0;
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(probe)) !== null) {
      const start = m.index - offset;
      const end = start + m[0].length;
      if (end > start && start >= 0) {
        spans.push({ start, end });
      }
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  for (const secret of loadedSecrets) {
    let pos = 0;
    while ((pos = text.indexOf(secret, pos)) !== -1) {
      spans.push({ start: pos, end: pos + secret.length });
      pos += secret.length;
    }
  }
  if (!chunkLarge || (text.length <= MAX_DECODE_BYTES && Buffer.byteLength(text, "utf8") <= MAX_DECODE_BYTES)) {
    collectDecodedSpans(text, 0, spans);
  } else {
    const overlap = Math.min(DECODE_CHUNK_CHARS, Math.max(DECODE_OVERLAP_CHARS, maxLoadedSecretLength * 2));
    for (let pos = 0; pos < text.length; pos += DECODE_CHUNK_CHARS) {
      let winStart = Math.max(0, pos - overlap);
      let winEnd = Math.min(text.length, pos + DECODE_CHUNK_CHARS + overlap);
      if (winStart > 0 && text.charCodeAt(winStart) >= 0xdc00 && text.charCodeAt(winStart) <= 0xdfff) winStart--;
      if (winEnd < text.length && text.charCodeAt(winEnd - 1) >= 0xd800 && text.charCodeAt(winEnd - 1) <= 0xdbff) winEnd++;
      collectDecodedSpans(text.slice(winStart, winEnd), winStart, spans);
    }
  }
  return mergeSpans(spans);
}

function findHomeDirSpans(text: string, secretSpans: readonly Span[]): Span[] {
  if (!HOME_DIR) return [];
  const spans: Span[] = [];
  const win = process.platform === "win32";
  const needles = win && HOME_DIR_FWD_LOWER !== HOME_DIR_LOWER ? [HOME_DIR_LOWER, HOME_DIR_FWD_LOWER] : [win ? HOME_DIR_LOWER : HOME_DIR];
  const haystack = win ? text.toLowerCase() : text;
  const scanRange = (from: number, to: number) => {
    for (const needle of needles) {
      let idx = from;
      while (idx + HOME_DIR.length <= to) {
        const hit = haystack.indexOf(needle, idx);
        if (hit === -1 || hit + HOME_DIR.length > to) break;
        spans.push({ start: hit, end: hit + HOME_DIR.length });
        idx = hit + HOME_DIR.length;
      }
    }
  };
  let cursor = 0;
  for (const s of secretSpans) {
    if (s.start > cursor) scanRange(cursor, s.start);
    cursor = s.end;
  }
  if (cursor < text.length) scanRange(cursor, text.length);
  return needles.length > 1 && spans.length > 1 ? mergeSpans(spans) : spans;
}

function collectAllSpans(text: string, prevIsWord: boolean, chunkLarge = false): { spans: ReplacementSpan[]; hasSecret: boolean } {
  const secretSpans = findSecretSpans(text, prevIsWord, chunkLarge);
  const homeSpans = findHomeDirSpans(text, secretSpans);
  if (secretSpans.length === 0 && homeSpans.length === 0) {
    return { spans: [], hasSecret: false };
  }
  const combined: ReplacementSpan[] = [
    ...secretSpans.map((s) => ({ ...s, replacement: "[REDACTED:VALUE]" })),
    ...homeSpans.map((s) => ({ ...s, replacement: "~" })),
  ];
  combined.sort((a, b) => a.start - b.start);
  return { spans: combined, hasSecret: secretSpans.length > 0 };
}

function renderPrefix(text: string, spans: readonly ReplacementSpan[], limit: number): string {
  if (spans.length === 0) return text.slice(0, limit);
  let out = "";
  let cursor = 0;
  for (const s of spans) {
    if (s.start >= limit) break;
    if (s.start > cursor) out += text.slice(cursor, s.start);
    out += s.replacement;
    cursor = s.end;
  }
  if (cursor < limit) out += text.slice(cursor, limit);
  return out;
}

export function scrubSecretValuesOnlyWithFlag(value: string): { out: string; matchedSecretValue: boolean } {
  const secretSpans = findSecretSpans(value, false);
  if (secretSpans.length === 0) return { out: value, matchedSecretValue: false };
  const spans = secretSpans.map((s) => ({ ...s, replacement: "[REDACTED:VALUE]" }));
  return { out: renderPrefix(value, spans, value.length), matchedSecretValue: true };
}

function scrubHomeDirOnly(value: string): string {
  const homeSpans = findHomeDirSpans(value, []);
  if (homeSpans.length === 0) return value;
  const spans = homeSpans.map((s) => ({ ...s, replacement: "~" }));
  return renderPrefix(value, spans, value.length);
}

export function scrubValueWithFlag(value: string): { out: string; matchedSecretValue: boolean } {
  const { spans, hasSecret } = collectAllSpans(value, false);
  if (spans.length === 0) return { out: value, matchedSecretValue: false };
  return { out: renderPrefix(value, spans, value.length), matchedSecretValue: hasSecret };
}

export function isJsonSecretFieldName(name: string): boolean {
  const lower = name.toLowerCase();
  return JSON_SECRET_KEY_SUFFIXES.some((sfx) => lower.endsWith(sfx));
}

function walkJsonValue(
  node: unknown,
  underSecretField: boolean,
  state: { changed: boolean; secretSuspect: boolean },
): unknown {
  if (typeof node === "string") {
    const { out, matchedSecretValue } = scrubSecretValuesOnlyWithFlag(node);
    if (underSecretField && !matchedSecretValue) {
      if (node !== "[REDACTED]") state.changed = true;
      return "[REDACTED]";
    }
    if (out !== node) state.changed = true;
    if (matchedSecretValue) state.secretSuspect = true;
    return out;
  }
  if (Array.isArray(node)) {
    return node.map((el) => walkJsonValue(el, underSecretField, state));
  }
  if (node !== null && typeof node === "object") {
    // Null prototype keeps own "__proto__" properties serializable instead of mutating Object.prototype.
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const keyScrub = scrubSecretValuesOnlyWithFlag(k);
      let nk = keyScrub.out;
      if (keyScrub.out !== k) state.changed = true;
      if (keyScrub.matchedSecretValue) state.secretSuspect = true;
      if (nk in out) {
        let n = 2;
        while (`${nk}__${n}` in out) n++;
        nk = `${nk}__${n}`;
        state.changed = true;
      }
      out[nk] = walkJsonValue(v, underSecretField || isJsonSecretFieldName(k) || isJsonSecretFieldName(nk), state);
    }
    return out;
  }
  return node;
}

export function scrubStringLarge(value: string): string {
  const { spans } = collectAllSpans(value, false, true);
  if (spans.length === 0) return value;
  return renderPrefix(value, spans, value.length);
}

export function scrubStringWithFlag(value: string): { out: string; matchedSecretValue: boolean } {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
    value.length <= MAX_JSON_SCRUB_BYTES &&
    Buffer.byteLength(value, "utf8") <= MAX_JSON_SCRUB_BYTES
  ) {
    let parsed: unknown;
    let ok = false;
    try {
      parsed = JSON.parse(value);
      ok = true;
    } catch {}
    if (ok) {
      const state = { changed: false, secretSuspect: false };
      const walked = walkJsonValue(parsed, false, state);
      const serialized = state.changed ? JSON.stringify(walked) : value;
      return {
        out: scrubHomeDirOnly(serialized),
        matchedSecretValue: state.secretSuspect,
      };
    }
  }
  return scrubValueWithFlag(value);
}

export class StreamScrubber {
  private buf = "";
  private prevIsWord = false;

  push(chunk: string): string {
    if (chunk.length === 0) return "";
    this.buf += chunk;
    const tailLen = Math.max(DEFAULT_STREAM_TAIL, maxLoadedSecretLength, HOME_DIR.length);
    if (this.buf.length <= tailLen) return "";

    let cut = this.buf.length - tailLen;
    if (cut > 0 && cut < this.buf.length) {
      const prev = this.buf.charCodeAt(cut - 1);
      const next = this.buf.charCodeAt(cut);
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        cut--;
      }
    }
    if (cut <= 0) return "";

    const { spans } = collectAllSpans(this.buf, this.prevIsWord);
    for (const s of spans) {
      if (s.start < cut && s.end > cut) {
        cut = s.start;
        break;
      }
    }
    if (cut <= 0) return "";

    const out = renderPrefix(this.buf, spans, cut);
    this.prevIsWord = /\w/.test(this.buf[cut - 1]!);
    this.buf = this.buf.slice(cut);
    return out;
  }

  flush(): string {
    if (this.buf.length === 0) {
      this.prevIsWord = false;
      return "";
    }
    const { spans } = collectAllSpans(this.buf, this.prevIsWord);
    const out = renderPrefix(this.buf, spans, this.buf.length);
    this.buf = "";
    this.prevIsWord = false;
    return out;
  }
}

const OSC_RE = /\x1b\][^\x07\x1b\\]*(?:\x07|\x1b\\)/g;
const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ESC_RE = /\x1b[()][0-2]|\x1b[()#%*+][0-9A-Za-z]|\x1b[0-9A-Za-z]/g;

export function stripTerminalEscapes(text: string): string {
  let out = text.replace(OSC_RE, "");
  out = out.replace(CSI_RE, "");
  out = out.replace(ESC_RE, "");
  out = out.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  return out;
}
