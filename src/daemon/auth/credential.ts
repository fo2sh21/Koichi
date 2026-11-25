import { closeSync, constants, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { z } from "zod";

export const Credential = z.strictObject({
  daemonId: z.string().min(1).max(256),
  clientId: z.string().min(1).max(256),
  privateKey: z.string().min(1).max(8192),
  hostFingerprint: z.string().min(1).max(256),
});
export type Credential = z.infer<typeof Credential>;

export function parseCredential(text: string): Credential {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("invalid credential: not JSON");
  }
  const parsed = Credential.safeParse(raw);
  if (!parsed.success) throw new Error(`invalid credential: ${parsed.error.issues[0]?.message ?? "bad shape"}`);
  return parsed.data;
}

export function serializeCredential(c: Credential): string {
  return JSON.stringify(Credential.parse(c));
}

export function writeCredentialFile(path: string, c: Credential): void {
  const data = Buffer.from(serializeCredential(c), "utf8");
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    writeSync(fd, data, 0, data.byteLength);
    fsyncSync(fd);
  } finally {
    if (fd !== null) closeSync(fd);
  }
  if (!existsSync(path)) throw new Error(`credential write failed: ${path}`);
}

export function readCredentialFile(path: string): Credential {
  return parseCredential(readFileSync(path, "utf8"));
}
