import { readFileSync, statSync } from "node:fs";
import { canonicalJson } from "../../core/jcs.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import { gatherEvidence, type EvidenceScope } from "./evidence.ts";

const MAX_HASHED_BYTES = 32 * 1024 * 1024;

function targetState(abs: string | undefined): string {
  if (abs === undefined) return "none";
  // Looking up a network path would contact the host it names.
  if (/^[\\/]{2}/.test(abs)) return "network";
  try {
    const stat = statSync(abs);
    if (!stat.isFile()) return "not-a-file";
    return stat.size > MAX_HASHED_BYTES ? `${stat.size}:${stat.mtimeMs}` : sha256Hex(readFileSync(abs));
  } catch {
    return "missing";
  }
}

/** Fingerprint of what a call relies on. The evidence hides large and secret files, so the target is hashed on its own. */
export function callStateDigest(call: { tool: string; args: unknown; abs: string | undefined; scope: EvidenceScope }): string {
  const evidence = gatherEvidence(call);
  return sha256Hex(canonicalJson([evidence.digest, targetState(call.abs)]));
}
