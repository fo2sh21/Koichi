import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCredential, type Credential } from "../daemon/auth/credential.ts";
import type { KeyBackend } from "../daemon/auth/key-store.ts";

export async function loadLocalCredential(stateDir: string, backend: KeyBackend): Promise<Credential | null> {
  let daemonId: string;
  try {
    daemonId = readFileSync(join(stateDir, "daemon-id"), "utf8").trim();
  } catch {
    return null;
  }
  if (daemonId.length === 0) return null;
  let raw: string | null;
  try {
    raw = await backend.get(`client-${daemonId}`);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    return parseCredential(raw);
  } catch {
    return null;
  }
}
