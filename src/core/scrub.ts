import { secretsPossiblyIn } from "./scrub-prefilter.ts";
import { SECRET_VALUE_PATTERNS } from "../tools/contracts.ts";
import { encodedSecretSpans, percentDecodeMapped } from "./scrub-encoded.ts";
import { findHomeDirSpans, mergeSpans, type Span } from "./scrub-home.ts";
import { joinSecretAndFieldSpans } from "./scrub-merge.ts";
import { scanJsonSecretFieldValues, type JsonHoldInfo } from "./scrub-json-fields.ts";
import { extendPemBody, secretEndAroundHeader } from "./scrub-pem-span.ts";
import { findPatternHold, type PatternHoldInfo } from "./scrub-pattern-hold.ts";
import { buildCleanProbe, stripTerminalEscapes } from "./scrub-probe.ts";
import { MAX_HOLD_CHARS, createStreamScrubberClass, type ReplacementSpan } from "./scrub-stream.ts";

export { stripTerminalEscapes };

const MAX_JSON_SCRUB_BYTES = 1_048_576;
const MIN_LOADED_SECRET_LENGTH = 8;
const ENCODED_VARIANT_MIN_LENGTH = 12;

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
  "access_tokens",
] as const;

const loadedSecrets = new Set<string>();
let maxLoadedSecretLength = 0;

// Field names and labels repeat in every event. A clean verdict holds only for the secrets loaded so far.
const cleanShortTexts = new Set<string>();
const CLEAN_TEXT_MAX_CHARS = 64;
const CLEAN_TEXTS_MAX = 2_000;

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
    cleanShortTexts.clear();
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

function collectDirectSpans(
  text: string,
  prevIsWord: boolean,
  out: Span[],
  map?: (start: number, end: number) => Span,
): void {
  // Prepending "_" preserves \b behavior across stream chunk cuts without matching any SECRET_VALUE_PATTERNS prefix.
  const probe = prevIsWord ? `_${text}` : text;
  const offset = prevIsWord ? 1 : 0;
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(probe)) !== null) {
      const start = m.index - offset;
      const probeEnd = extendPemBody(probe, m.index, re.lastIndex);
      re.lastIndex = probeEnd;
      const end = probeEnd - offset;
      if (end > start && start >= 0) {
        out.push(map ? map(start, end) : { start, end });
      }
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  for (const secret of secretsPossiblyIn(text, loadedSecrets)) {
    let pos = 0;
    while ((pos = text.indexOf(secret, pos)) !== -1) {
      const end = pos + secret.length;
      out.push(map ? map(pos, end) : { start: pos, end });
      pos = end;
    }
  }
}

function collectDecodedSpans(text: string, base: number, out: Span[]): void {
  for (const s of encodedSecretSpans(text, SECRET_VALUE_PATTERNS, loadedSecrets, MAX_DECODE_BYTES)) {
    out.push({ start: base + s.start, end: base + s.end });
  }
}

function collectDecodedPass(text: string, chunkLarge: boolean, spans: Span[]): void {
  if (!chunkLarge || (text.length <= MAX_DECODE_BYTES && Buffer.byteLength(text, "utf8") <= MAX_DECODE_BYTES)) {
    collectDecodedSpans(text, 0, spans);
    return;
  }
  const overlap = Math.min(DECODE_CHUNK_CHARS, Math.max(DECODE_OVERLAP_CHARS, maxLoadedSecretLength * 2));
  for (let pos = 0; pos < text.length; pos += DECODE_CHUNK_CHARS) {
    let winStart = Math.max(0, pos - overlap);
    let winEnd = Math.min(text.length, pos + DECODE_CHUNK_CHARS + overlap);
    if (winStart > 0 && text.charCodeAt(winStart) >= 0xdc00 && text.charCodeAt(winStart) <= 0xdfff) winStart--;
    if (winEnd < text.length && text.charCodeAt(winEnd - 1) >= 0xd800 && text.charCodeAt(winEnd - 1) <= 0xdbff) winEnd++;
    collectDecodedSpans(text.slice(winStart, winEnd), winStart, spans);
  }
}

function findSecretSpans(text: string, prevIsWord: boolean, chunkLarge = false): Span[] {
  if (prevIsWord || text.length > CLEAN_TEXT_MAX_CHARS) return scanSecretSpans(text, prevIsWord, chunkLarge);
  if (cleanShortTexts.has(text)) return [];
  const spans = scanSecretSpans(text, prevIsWord, chunkLarge);
  if (spans.length === 0) {
    if (cleanShortTexts.size >= CLEAN_TEXTS_MAX) cleanShortTexts.clear();
    cleanShortTexts.add(text);
  }
  return spans;
}

function scanSecretSpans(text: string, prevIsWord: boolean, chunkLarge: boolean): Span[] {
  const spans: Span[] = [];
  collectDirectSpans(text, prevIsWord, spans);
  collectDecodedPass(text, chunkLarge, spans);
  const probeView = buildCleanProbe(text);
  if (probeView !== null) {
    const mapSpan = (start: number, end: number): Span => ({
      start: probeView.startOf[start]!,
      end: probeView.endOf[end - 1]!,
    });
    collectDirectSpans(probeView.text, prevIsWord, spans, mapSpan);
    const probeDecoded: Span[] = [];
    collectDecodedPass(probeView.text, chunkLarge, probeDecoded);
    for (const s of probeDecoded) {
      spans.push(mapSpan(s.start, s.end));
    }
  }
  return mergeSpans(spans);
}

/** Shared detection check across plain, encoded (up to 2 levels), and escape/control-split forms. */
export function hasSecretValue(text: string): boolean {
  return findSecretSpans(text, false).length > 0;
}

export function findSecretValueSpans(text: string): Span[] {
  return findSecretSpans(text, false);
}

export function secretBoundaryLookahead(): number {
  return Math.max(4096, maxLoadedSecretLength * 3 + 1024);
}

function collectAllSpans(
  text: string,
  prevIsWord: boolean,
  chunkLarge = false,
  includeJsonFields = false,
  atEnd = false,
  collapseOver = Number.POSITIVE_INFINITY,
  inProse = false,
): { spans: ReplacementSpan[]; hasSecret: boolean; holdFrom: number | null; hold: JsonHoldInfo | PatternHoldInfo | null } {
  const secretSpans = findSecretSpans(text, prevIsWord, chunkLarge);
  let jsonSpans: ReplacementSpan[] = [];
  let holdFrom: number | null = null;
  let hold: JsonHoldInfo | PatternHoldInfo | null = null;
  if (includeJsonFields) {
    const scanned = scanJsonSecretFieldValues(text, isJsonSecretFieldName, isTokenLabel, atEnd, collapseOver, inProse);
    holdFrom = scanned.holdFrom;
    hold = scanned.hold;
    jsonSpans = scanned.spans;
  }
  if (hold === null && secretSpans.some((s) => s.end === text.length)) {
    const patternHold = findPatternHold(text, prevIsWord);
    if (patternHold) {
      hold = patternHold;
      holdFrom = patternHold.start;
    }
  }
  const maskedForHome =
    jsonSpans.length > 0 ? mergeSpans([...secretSpans, ...jsonSpans.map((s) => ({ start: s.start, end: s.end }))]) : secretSpans;
  const homeSpans = findHomeDirSpans(text, maskedForHome);
  if (secretSpans.length === 0 && jsonSpans.length === 0 && homeSpans.length === 0) {
    return { spans: [], hasSecret: false, holdFrom, hold };
  }
  const combined: ReplacementSpan[] = [
    ...joinSecretAndFieldSpans(text, secretSpans, jsonSpans),
    ...homeSpans.map((s) => ({ ...s, replacement: "~" })),
  ];
  combined.sort((a, b) => a.start - b.start);
  return { spans: combined, hasSecret: secretSpans.length > 0, holdFrom, hold };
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
  return JSON_SECRET_KEY_SUFFIXES.some(
    (sfx) => lower.endsWith(sfx) || (sfx !== "token" && lower.endsWith(`${sfx}s`)),
  );
}

// A "token" field often names a unit or type. Only these exact words are kept; anything else is treated as a secret.
const TOKEN_LABELS = new Set(["count", "total", "usage", "limit", "budget", "input", "output", "string", "number"]);

function isTokenLabel(name: string, value: unknown): boolean {
  return typeof value === "string" && TOKEN_LABELS.has(value) && name.toLowerCase().endsWith("token");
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
      const secretField = (isJsonSecretFieldName(k) || isJsonSecretFieldName(nk)) && !isTokenLabel(k, v);
      out[nk] = walkJsonValue(v, underSecretField || secretField, state);
    }
    return out;
  }
  return node;
}

function scrubStringLargeWithFlag(value: string): { out: string; matchedSecretValue: boolean } {
  const { spans, hasSecret } = collectAllSpans(value, false, true, true, true, Number.POSITIVE_INFINITY, !/^\s*[{[]/.test(value));
  if (spans.length === 0) return { out: value, matchedSecretValue: false };
  return { out: renderPrefix(value, spans, value.length), matchedSecretValue: hasSecret };
}

export function scrubStringLarge(value: string): string {
  return scrubStringLargeWithFlag(value).out;
}

/** Redacts any secret span straddling `cut`, keeping the returned prefix length <= `cut`. */
export function redactBoundarySecrets(fullText: string, cut: number): string {
  if (cut <= 0) return "";
  if (cut >= fullText.length) return fullText;
  const look = secretBoundaryLookahead();
  let winStart = Math.max(0, cut - look);
  let winEnd = Math.min(fullText.length, cut + look);
  if (winStart > 0 && fullText.charCodeAt(winStart) >= 0xdc00 && fullText.charCodeAt(winStart) <= 0xdfff) winStart--;
  if (winEnd < fullText.length && fullText.charCodeAt(winEnd - 1) >= 0xd800 && fullText.charCodeAt(winEnd - 1) <= 0xdbff) winEnd++;
  const prevIsWord = winStart > 0 && /\w/.test(fullText[winStart - 1]!);
  const straddling = findSecretSpans(fullText.slice(winStart, winEnd), prevIsWord, true)
    .map((s) => ({ start: winStart + s.start, end: winStart + s.end }))
    .filter((s) => s.start < cut && s.end > cut);
  if (straddling.length === 0) return fullText.slice(0, cut);
  const first = straddling[0]!;
  const marker = "[REDACTED:VALUE]";
  if (cut - first.start >= marker.length) {
    return `${fullText.slice(0, first.start)}${marker}`;
  }
  return fullText.slice(0, first.start);
}

export function scrubStringWithFlag(value: string): { out: string; matchedSecretValue: boolean } {
  const byteLen = value.length > MAX_JSON_SCRUB_BYTES ? value.length : Buffer.byteLength(value, "utf8");
  if (byteLen > MAX_JSON_SCRUB_BYTES) {
    return scrubStringLargeWithFlag(value);
  }
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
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
    const { spans, hasSecret } = collectAllSpans(value, false, false, true, true);
    if (spans.length === 0) return { out: value, matchedSecretValue: false };
    return { out: renderPrefix(value, spans, value.length), matchedSecretValue: hasSecret };
  }
  const { spans, hasSecret } = collectAllSpans(value, false, false, true, true, Number.POSITIVE_INFINITY, true);
  if (spans.length === 0) return { out: value, matchedSecretValue: false };
  return { out: renderPrefix(value, spans, value.length), matchedSecretValue: hasSecret };
}

export function scrubJsonFieldsInText(value: string): string {
  if (!value.includes('"') || !value.includes(':')) return value;
  const { spans } = collectAllSpans(value, false, false, true, true);
  if (spans.length === 0) return value;
  return renderPrefix(value, spans, value.length);
}

export const StreamScrubber = createStreamScrubberClass({
  collectAllSpans: (text, prevIsWord, atEnd) => collectAllSpans(text, prevIsWord, true, true, atEnd ?? false, MAX_HOLD_CHARS),
  renderPrefix,
  getMaxLoadedSecretLength: () => maxLoadedSecretLength,
  secretEndAroundHeader: (text, start) => secretEndAroundHeader(text, start, loadedSecrets),
});
