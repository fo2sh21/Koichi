import {
  findSecretValueSpans,
  redactBoundarySecrets,
  scrubJsonFieldsInText,
  scrubSecretValuesOnlyWithFlag,
  secretBoundaryLookahead,
} from "../../core/scrub.ts";
import { findPatternHold } from "../../core/scrub-pattern-hold.ts";
import { PemHold } from "../../core/scrub-pem-hold.ts";

export const BG_RING_LOOKBACK = 8192;
const REDACTED = "[REDACTED:VALUE]";
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;

interface ActiveRedaction {
  startAbs: number;
  endAbs: number | null;
  kind: "closed" | "pattern" | "pem";
  allowed?: Set<number>;
  hold?: PemHold;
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
    } else if (a.hold) {
      a.endAbs = feedKey(a.hold, chunk, oldTotal);
    }
  }
}

// latin1 keeps one character per byte, so the parser's leftover length gives the byte where the key ends.
function feedKey(hold: PemHold, bytes: Buffer, startAbs: number): number | null {
  const res = hold.feed(bytes.toString("latin1"));
  return res.done ? startAbs + bytes.length - res.replay.length : null;
}

function hasCoveringActive(active: ActiveRedaction[], startAbs: number, endAbs: number | null): boolean {
  return active.some(
    (a) => a.startAbs <= startAbs && (a.endAbs === null || (endAbs !== null && a.endAbs >= endAbs)),
  );
}

function detectActive(active: ActiveRedaction[], pre: Buffer, preStartAbs: number, cutAbs: number): void {
  const bytesText = pre.toString("latin1");
  PEM_BEGIN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PEM_BEGIN.exec(bytesText)) !== null) {
    const beginAbs = preStartAbs + m.index;
    if (beginAbs >= cutAbs) break;
    const afterBegin = m.index + m[0].length;
    const hold = new PemHold();
    const endAbs = feedKey(hold, pre.subarray(afterBegin), preStartAbs + afterBegin);
    if ((endAbs === null || endAbs > cutAbs) && !hasCoveringActive(active, beginAbs, endAbs)) {
      active.push({ startAbs: beginAbs, endAbs, kind: "pem", hold });
    }
    if (endAbs === null) break;
    PEM_BEGIN.lastIndex = Math.max(afterBegin, endAbs - preStartAbs);
  }
  const preText = pre.toString("utf8");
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

function trimRing(entry: BgRing, limit: number): void {
  const excess = entry.keptBytes - limit;
  if (excess <= 0) return;
  const preStartAbs = entry.totalBytes - entry.keptBytes;
  const cutAbs = preStartAbs + excess;
  detectActive((entry.active ??= []), Buffer.concat(entry.chunks), preStartAbs, cutAbs);
  let remaining = excess;
  let drop = 0;
  while (drop < entry.chunks.length - 1 && entry.chunks[drop]!.length <= remaining) {
    remaining -= entry.chunks[drop]!.length;
    drop++;
  }
  entry.chunks.splice(0, drop);
  entry.chunks[0] = entry.chunks[0]!.subarray(remaining);
  entry.keptBytes = limit;
  if (entry.active) {
    entry.active = entry.active.filter((a) => a.endAbs === null || a.endAbs > cutAbs);
  }
}

function ringLimit(visibleCap: number): number {
  return visibleCap + Math.max(BG_RING_LOOKBACK, secretBoundaryLookahead());
}

export function bgRingAppend(entry: BgRing, chunk: Buffer, visibleCap: number): void {
  const oldTotal = entry.totalBytes;
  entry.totalBytes += chunk.length;
  entry.chunks.push(chunk);
  entry.keptBytes += chunk.length;
  advanceActive(entry, oldTotal, chunk);
  const limit = ringLimit(visibleCap);
  if (entry.keptBytes > limit * 2) trimRing(entry, limit);
}

export function bgRingOutputText(entry: BgRing, visibleCap: number): string {
  trimRing(entry, ringLimit(visibleCap));
  const raw = Buffer.concat(entry.chunks);
  if (entry.totalBytes <= visibleCap || raw.length <= visibleCap) return scrubJsonFieldsInText(raw.toString("utf8"));
  const visibleStartAbs = entry.totalBytes - visibleCap;
  const bufferStartAbs = entry.totalBytes - raw.length;
  const active = [...(entry.active ?? [])];
  detectActive(active, raw, bufferStartAbs, visibleStartAbs);
  let coveredTo = -1;
  for (const a of active) {
    if (a.startAbs > visibleStartAbs) continue;
    coveredTo = Math.max(coveredTo, a.endAbs ?? entry.totalBytes);
  }
  if (coveredTo >= entry.totalBytes) return REDACTED;
  if (coveredTo > visibleStartAbs) {
    const remText = raw.subarray(coveredTo - bufferStartAbs).toString("utf8");
    return REDACTED + scrubJsonFieldsInText(scrubSecretValuesOnlyWithFlag(remText).out);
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
