import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCredential, type Credential } from "./credential.ts";
import { defaultKeyBackend, type KeyBackend } from "./key-store.ts";

export type ProgramCredentialResult =
  | { ok: true; credential: Credential }
  | { ok: false; error: string };

interface StoredRecord {
  clientId?: unknown;
  name?: unknown;
  kind?: unknown;
  actsAsUser?: unknown;
}

export function programKeyName(clientId: string): string {
  return `program-${clientId}`;
}

function connectHint(name: string): string {
  return `run "koichi connect ${name}"`;
}

export async function loadProgramCredential(
  stateDir: string,
  name: string,
  backend?: KeyBackend,
): Promise<ProgramCredentialResult> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(stateDir, "clients.json"), "utf8"));
  } catch {
    return { ok: false, error: `no connected program named "${name}"; ${connectHint(name)}` };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: `no connected program named "${name}"; ${connectHint(name)}` };
  }
  const rec = (raw as StoredRecord[]).find((r) => typeof r === "object" && r !== null && r.name === name);
  if (!rec || rec.kind !== "agent" || rec.actsAsUser !== true || typeof rec.clientId !== "string" || rec.clientId.length === 0) {
    return { ok: false, error: `no connected program named "${name}"; ${connectHint(name)}` };
  }
  let text: string | null;
  try {
    text = await (backend ?? (await defaultKeyBackend())).get(programKeyName(rec.clientId));
  } catch {
    return { ok: false, error: `cannot read the stored key for program "${name}"; ${connectHint(name)}` };
  }
  if (text === null) {
    return { ok: false, error: `the stored key for program "${name}" is missing; ${connectHint(name)}` };
  }
  let credential: Credential;
  try {
    credential = parseCredential(text);
  } catch {
    return { ok: false, error: `the stored key for program "${name}" is not valid; ${connectHint(name)}` };
  }
  if (credential.clientId !== rec.clientId) {
    return { ok: false, error: `the stored key for program "${name}" does not match its record; ${connectHint(name)}` };
  }
  return { ok: true, credential };
}
