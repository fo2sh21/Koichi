import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureSafeDir, writeTmpThenRename } from "../../core/state-dir.ts";
import { fingerprint, generateKeyPair } from "./handshake.ts";
import type { KeyBackend } from "./key-store.ts";

export interface HostIdentity {
  daemonId: string;
  publicKey: string;
  privateKey: string;
  fingerprint: string;
}

function derivePublicKey(privateKey: string): string {
  const priv = createPrivateKey({
    key: Buffer.from(privateKey, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  const pub = createPublicKey(priv);
  const jwk = pub.export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new Error("public key export failed");
  return jwk.x;
}

export async function loadOrCreateHostIdentity(stateDir: string, backend: KeyBackend): Promise<HostIdentity> {
  ensureSafeDir(stateDir);
  const idPath = join(stateDir, "daemon-id");
  let daemonId: string | null = null;
  if (existsSync(idPath)) {
    daemonId = readFileSync(idPath, "utf8").trim();
    if (daemonId.length === 0) throw new Error(`invalid daemon id in ${idPath}`);
  } else {
    daemonId = randomBytes(16).toString("hex");
    const tmp = join(stateDir, `.tmp-daemon-id-${process.pid}`);
    writeTmpThenRename(tmp, idPath, Buffer.from(daemonId + "\n", "utf8"), 0o600);
  }
  const keyName = `host-${daemonId}`;
  let privateKey = await backend.get(keyName);
  const pubPath = join(stateDir, "host.pub");
  const pubExists = existsSync(pubPath);
  if (privateKey === null) {
    if (pubExists) throw new Error(`host key missing in backend for daemon ${daemonId}`);
    const kp = generateKeyPair();
    await backend.set(keyName, kp.privateKey);
    privateKey = kp.privateKey;
    const tmp = join(stateDir, `.tmp-host-pub-${process.pid}`);
    writeTmpThenRename(tmp, pubPath, Buffer.from(kp.publicKey, "utf8"), 0o600);
    return { daemonId, publicKey: kp.publicKey, privateKey, fingerprint: fingerprint(kp.publicKey) };
  }
  const publicKey = derivePublicKey(privateKey);
  if (pubExists) {
    const onDisk = readFileSync(pubPath, "utf8").trim();
    if (onDisk !== publicKey) throw new Error(`host public key mismatch for daemon ${daemonId}`);
  } else {
    const tmp = join(stateDir, `.tmp-host-pub-${process.pid}`);
    writeTmpThenRename(tmp, pubPath, Buffer.from(publicKey, "utf8"), 0o600);
  }
  return { daemonId, publicKey, privateKey, fingerprint: fingerprint(publicKey) };
}
