import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";

export interface HostProofInput {
  challenge: string;
  clientNonce: string;
}

export interface ClientProofInput {
  challenge: string;
  clientNonce: string;
  hostFingerprint: string;
  clientId: string;
}

export function generateKeyPair(): { publicKey: string; privateKey: string } {
  const kp = generateKeyPairSync("ed25519");
  const jwk = kp.publicKey.export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new Error("ed25519 public key export failed");
  const der = kp.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  return { publicKey: jwk.x, privateKey: der.toString("base64url") };
}

export function fingerprint(publicKey: string): string {
  const raw = Buffer.from(publicKey, "base64url");
  return "sha256:" + createHash("sha256").update(raw).digest("hex");
}

export interface PairedBody {
  clientId?: unknown;
  publicKey?: unknown;
  publicKeyFingerprint?: unknown;
  name?: unknown;
  kind?: unknown;
  scopes?: unknown;
  projects?: unknown;
  createdAt?: unknown;
  actsAsUser?: unknown;
  maxRuns?: unknown;
}

// A random public key can look like a secret, and the log redacts it. The fingerprint is hex and survives.
export function pairedKeyMatches(body: PairedBody, publicKey: string): boolean {
  if (typeof body.publicKeyFingerprint === "string") return body.publicKeyFingerprint === fingerprint(publicKey);
  return body.publicKey === publicKey;
}

export function newNonce(): string {
  return randomBytes(32).toString("base64url");
}

function encodeField(value: string): Buffer {
  const body = Buffer.from(value, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.byteLength);
  return Buffer.concat([len, body]);
}

export function hostProofPayload(input: HostProofInput): Buffer {
  return Buffer.concat([
    Buffer.from("koichi-auth-v1/host", "utf8"),
    encodeField(input.challenge),
    encodeField(input.clientNonce),
  ]);
}

export function clientProofPayload(input: ClientProofInput): Buffer {
  return Buffer.concat([
    Buffer.from("koichi-auth-v1/client", "utf8"),
    encodeField(input.challenge),
    encodeField(input.clientNonce),
    encodeField(input.hostFingerprint),
    encodeField(input.clientId),
  ]);
}

export function sign(privateKey: string, payload: Buffer): string {
  const key = createPrivateKey({
    key: Buffer.from(privateKey, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  return cryptoSign(null, payload, key).toString("base64url");
}

export function verify(publicKey: string, payload: Buffer, signature: string): boolean {
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: publicKey },
      format: "jwk",
    });
    const sig = Buffer.from(signature, "base64url");
    if (sig.byteLength !== 64) return false;
    return cryptoVerify(null, payload, key, sig);
  } catch {
    return false;
  }
}
