import { containsSecretValue } from "../state-dir.ts";
import { scrubSecretValuesOnlyWithFlag } from "../scrub.ts";

function textHasSecret(text: string): boolean {
  return containsSecretValue(text) || scrubSecretValuesOnlyWithFlag(text).matchedSecretValue;
}

function utf32(buf: Buffer, le: boolean): string {
  const out: string[] = [];
  for (let i = 0; i + 4 <= buf.length; i += 4) {
    const cp = le ? buf.readUInt32LE(i) : buf.readUInt32BE(i);
    out.push(cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : "�");
  }
  return out.join("");
}

function mostlyNul(buf: Buffer): boolean {
  const n = Math.min(buf.length, 4096);
  let z = 0;
  for (let i = 0; i < n; i++) if (buf[i] === 0) z++;
  return z * 2 >= n;
}

export function bytesContainSecret(buf: Buffer): boolean {
  if (textHasSecret(buf.toString("utf8"))) return true;
  if (!buf.includes(0)) return false;
  const even = buf.subarray(0, buf.length - (buf.length % 2));
  if (textHasSecret(even.toString("utf16le"))) return true;
  if (textHasSecret(Buffer.from(even).swap16().toString("utf16le"))) return true;
  if (buf.length < 4 || !mostlyNul(buf)) return false;
  return textHasSecret(utf32(buf, true)) || textHasSecret(utf32(buf, false));
}
