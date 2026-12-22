import { redactBoundarySecrets, scrubJsonFieldsInText, scrubSecretValuesOnlyWithFlag } from "../../core/scrub.ts";

export const BG_RING_LOOKBACK = 8192;
const REDACTED = "[REDACTED:VALUE]";

export interface BgRing {
  chunks: Buffer[];
  keptBytes: number;
  totalBytes: number;
}

export function bgRingAppend(entry: BgRing, chunk: Buffer, visibleCap: number): void {
  entry.totalBytes += chunk.length;
  entry.chunks.push(chunk);
  entry.keptBytes += chunk.length;
  const limit = visibleCap + BG_RING_LOOKBACK;
  while (entry.keptBytes > limit) {
    const first = entry.chunks[0]!;
    const excess = entry.keptBytes - limit;
    if (entry.chunks.length > 1 && first.length <= excess) {
      entry.chunks.shift();
      entry.keptBytes -= first.length;
    } else {
      entry.chunks[0] = first.subarray(excess);
      entry.keptBytes -= excess;
    }
  }
}

export function bgRingOutputText(entry: BgRing, visibleCap: number): string {
  const raw = Buffer.concat(entry.chunks);
  if (entry.totalBytes <= visibleCap || raw.length <= visibleCap) return scrubJsonFieldsInText(raw.toString("utf8"));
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
