import {
  findSecretValueSpans,
  redactBoundarySecrets,
  scrubJsonFieldsInText,
  scrubSecretValuesOnlyWithFlag,
  secretBoundaryLookahead,
} from "../../core/scrub.ts";
import { findPatternHold } from "../../core/scrub-pattern-hold.ts";

export const BG_RING_LOOKBACK = 8192;
const REDACTED = "[REDACTED:VALUE]";
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;

interface ActiveRedaction {
  startAbs: number;
  endAbs: number | null;
  kind: "closed" | "pattern" | "pem";
  allowed?: Set<number>;
  tail?: string;
}

export interface BgRing {
  chunks: Buffer[];
  keptBytes: number;
  totalBytes: number;
  active?: ActiveRedaction[];
}

function byteOffset(text: string, charIndex: number): number {
  return Buffer.byteLength(text.slice(0, charIndex), "utf8");
}

function advanceActive(entry: BgRing, oldTotal: number, chunk: Buffer): void {
  const active = entry.active;
  if (!active || active.length === 0) return;
  for (const a of active) {
    if (a.endAbs !== null) continue;
    if (a.kind === "pattern" && a.allowed) {
      for (let i = 0; i < chunk.length; i++) {
        if (!a.allowed.has(chunk[i]!)) {
          a.endAbs = oldTotal + i;
          break;
        }
      }
    } else if (a.kind === "pem") {
      const tail = a.tail ?? "";
      const text = tail + chunk.toString("latin1");
      const baseAbs = oldTotal - Buffer.byteLength(tail, "utf8");
      PEM_END.lastIndex = 0;
      const m = PEM_END.exec(text);
      if (m) {
        a.endAbs = baseAbs + m.index + m[0].length;
        a.tail = undefined;
      } else {
        a.tail = text.slice(Math.max(0, text.length - 64));
      }
    }
  }
}

function hasCoveringActive(active: ActiveRedaction[], startAbs: number, endAbs: number | null): boolean {
  return active.some(
    (a) => a.startAbs <= startAbs && (a.endAbs === null || (endAbs !== null && a.endAbs >= endAbs)),
  );
}

function detectActive(entry: BgRing, preText: string, preStartAbs: number, cutAbs: number): void {
  const active = entry.active ?? (entry.active = []);
  PEM_BEGIN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PEM_BEGIN.exec(preText)) !== null) {
    const beginAbs = preStartAbs + byteOffset(preText, m.index);
    if (beginAbs >= cutAbs) continue;
    const afterBegin = m.index + m[0].length;
    PEM_END.lastIndex = 0;
    const em = PEM_END.exec(preText.slice(afterBegin));
    let endAbs: number | null = null;
    if (em) {
      endAbs = preStartAbs + byteOffset(preText, afterBegin + em.index + em[0].length);
      if (endAbs <= cutAbs) continue;
    }
    if (!hasCoveringActive(active, beginAbs, endAbs)) {
      active.push({ startAbs: beginAbs, endAbs, kind: "pem", ...(endAbs === null ? { tail: "" } : {}) });
    }
  }
  const spans = findSecretValueSpans(preText);
  const hold = findPatternHold(preText, false);
  const holdAbs =
    hold && hold.start >= 0 ? preStartAbs + byteOffset(preText, hold.start) : -1;
  for (const sp of spans) {
    const piece = preText.slice(sp.start, sp.end);
    if (piece.startsWith("-----BEGIN ") && piece.includes("PRIVATE KEY-----")) continue;
    const startAbs = preStartAbs + byteOffset(preText, sp.start);
    const endAbs = preStartAbs + byteOffset(preText, sp.end);
    if (startAbs >= cutAbs || endAbs <= cutAbs) continue;
    if (hasCoveringActive(active, startAbs, endAbs)) continue;
    if (sp.end === preText.length && hold && holdAbs === startAbs) {
      const allowed = new Set<number>();
      for (let i = 0; i < hold.allowed.length; i++) allowed.add(hold.allowed.charCodeAt(i));
      active.push({ startAbs, endAbs: null, kind: "pattern", allowed });
    } else {
      active.push({ startAbs, endAbs, kind: "closed" });
    }
  }
}

export function bgRingAppend(entry: BgRing, chunk: Buffer, visibleCap: number): void {
  const oldTotal = entry.totalBytes;
  entry.totalBytes += chunk.length;
  const oldKept = entry.keptBytes;
  entry.chunks.push(chunk);
  entry.keptBytes += chunk.length;
  advanceActive(entry, oldTotal, chunk);
  const limit = visibleCap + Math.max(BG_RING_LOOKBACK, secretBoundaryLookahead());
  if (entry.keptBytes <= limit) return;
  const preStartAbs = oldTotal - oldKept;
  const excess = entry.keptBytes - limit;
  const cutAbs = preStartAbs + excess;
  const preText = Buffer.concat(entry.chunks).toString("utf8");
  detectActive(entry, preText, preStartAbs, cutAbs);
  let remaining = excess;
  while (remaining > 0) {
    const first = entry.chunks[0]!;
    if (entry.chunks.length > 1 && first.length <= remaining) {
      entry.chunks.shift();
      remaining -= first.length;
    } else {
      entry.chunks[0] = first.subarray(remaining);
      remaining = 0;
    }
  }
  entry.keptBytes -= excess;
  if (entry.active) {
    entry.active = entry.active.filter((a) => a.endAbs === null || a.endAbs > cutAbs);
  }
}

export function bgRingOutputText(entry: BgRing, visibleCap: number): string {
  const raw = Buffer.concat(entry.chunks);
  if (entry.totalBytes <= visibleCap || raw.length <= visibleCap) return scrubJsonFieldsInText(raw.toString("utf8"));
  if (entry.active && entry.active.length > 0) {
    const visibleStartAbs = entry.totalBytes - visibleCap;
    const covering = entry.active.find((a) => a.endAbs === null || a.endAbs > visibleStartAbs);
    if (covering && covering.startAbs <= visibleStartAbs) {
      const endAbs = covering.endAbs;
      if (endAbs === null || endAbs >= entry.totalBytes) return REDACTED;
      const relEnd = endAbs - (entry.totalBytes - raw.length);
      const remText = raw.subarray(relEnd).toString("utf8");
      return REDACTED + scrubJsonFieldsInText(scrubSecretValuesOnlyWithFlag(remText).out);
    }
  }
  const byteCut = raw.length - visibleCap;
  let boundary = byteCut;
  while (boundary > 0 && (raw[boundary]! & 0xc0) === 0x80) boundary--;
  const fullText = raw.toString("utf8");
  const cutChars = raw.subarray(0, boundary).toString("utf8").length;
  const plainPrefix = fullText.slice(0, cutChars);
  if (redactBoundarySecrets(fullText, cutChars) === plainPrefix) {
    return scrubJsonFieldsInText(raw.subarray(byteCut).toString("utf8"));
  }
  const whole = scrubSecretValuesOnlyWithFlag(fullText).out;
  const pre = scrubSecretValuesOnlyWithFlag(plainPrefix).out;
  let suffix: string;
  if (whole.startsWith(pre)) {
    suffix = whole.slice(pre.length);
  } else {
    let i = 0;
    const n = Math.min(pre.length, whole.length);
    while (i < n && pre.charCodeAt(i) === whole.charCodeAt(i)) i++;
    suffix = whole.slice(i + REDACTED.length);
  }
  return scrubJsonFieldsInText(REDACTED + suffix);
}
