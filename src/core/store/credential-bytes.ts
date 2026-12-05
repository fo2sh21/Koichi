import { containsSecretValue } from "../state-dir.ts";
import { scrubSecretValuesOnlyWithFlag } from "../scrub.ts";

function textHasSecret(text: string): boolean {
  return containsSecretValue(text) || scrubSecretValuesOnlyWithFlag(text).matchedSecretValue;
}

export function bytesContainSecret(buf: Buffer): boolean {
  if (textHasSecret(buf.toString("utf8"))) return true;
  if (!buf.includes(0)) return false;
  const even = buf.subarray(0, buf.length - (buf.length % 2));
  if (textHasSecret(even.toString("utf16le"))) return true;
  return textHasSecret(Buffer.from(even).swap16().toString("utf16le"));
}
