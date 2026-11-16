/**
 * The only sanctioned source of wall-clock time and entropy for kernel code (doc 37 §22.8).
 *
 * Two kinds of use exist, and every caller must say which one it is:
 *
 * - **Recorded:** the value is captured once and written into the event log (e.g. `node.entered`
 *   `nowMs` / `seed`, generated ids). Replay reads the logged value and never calls these again,
 *   so determinism holds. Node code reads time/randomness only through `SealedNodeRuntime`
 *   (`rt.now()` / `rt.random()`), which is derived from the recorded values.
 * - **Operational:** the value only drives liveness (watchdog, retry backoff) and never reaches
 *   the log or a policy decision.
 *
 * `tests/clock-ban.test.ts` fails on any raw `Date.now()` / `Math.random()` / `randomBytes` /
 * `randomUUID` / `new Date(` under `src/graph/`.
 */
import { randomBytes } from "node:crypto";

/** Milliseconds since the Unix epoch. */
export function wallClock(): number {
  return Date.now();
}

/** A fresh uniformly random 32-bit unsigned seed. */
export function entropySeed(): number {
  return randomBytes(4).readUInt32LE(0);
}

/** `bytes` random bytes, hex-encoded (for ids). */
export function entropyHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}
