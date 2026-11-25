export const PROTOCOL_VERSION = 1;

export interface VersionRange {
  min: number;
  max: number;
}

export type NegotiateResult = { ok: true; version: number } | { ok: false; reason: string };

export function negotiate(clientRange: { min: number; max: number }): NegotiateResult {
  const { min, max } = clientRange;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < 0 || min > max) {
    return { ok: false, reason: "invalid_range" };
  }
  if (max < PROTOCOL_VERSION || min > PROTOCOL_VERSION) {
    return { ok: false, reason: "version_mismatch" };
  }
  return { ok: true, version: PROTOCOL_VERSION };
}
