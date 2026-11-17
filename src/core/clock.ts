// Kernel code's only clock/entropy source. Recorded values must be logged (replay reads them back); operational ones must never reach the log.
import { randomBytes } from "node:crypto";

export function wallClock(): number {
  return Date.now();
}

export function entropySeed(): number {
  return randomBytes(4).readUInt32LE(0);
}

export function entropyHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}
