import type { KeychainStore } from "../link.ts";
import { deleteEntry, readEntry, writeEntry } from "./entries.ts";
import {
  loginServerKeyHash,
  serverEntryName,
  type LoginIdentity,
  type LoginServerRecord,
} from "./identity.ts";
import { withAsyncStateLock } from "./lock.ts";

const LOGIN_KEY_HASH_PATTERN = /^[0-9a-f]{64}$/;

function listedKeys(record: LoginServerRecord | undefined): string[] {
  if (!record || record.v !== 1 || !Array.isArray(record.keys)) return [];
  const keys: string[] = [];
  for (const key of record.keys) {
    if (typeof key === "string" && LOGIN_KEY_HASH_PATTERN.test(key) && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

function serverEntryFor(identity: LoginIdentity): string {
  return serverEntryName(loginServerKeyHash(identity));
}

function withListLock<T>(stateDir: string | undefined, identity: LoginIdentity, fn: () => Promise<T>): Promise<T> {
  if (stateDir === undefined) return fn();
  return withAsyncStateLock(
    stateDir,
    `mcp-login-${loginServerKeyHash(identity).slice(0, 16)}.lock`,
    "another Koichi process is updating this login; try again in a moment",
    fn,
  );
}

export async function readListedLoginKeys(keychain: KeychainStore, identity: LoginIdentity): Promise<string[]> {
  const record = await readEntry<LoginServerRecord>(keychain, serverEntryFor(identity));
  return listedKeys(record);
}

export async function writeListedLoginKeys(
  keychain: KeychainStore,
  identity: LoginIdentity,
  keys: readonly string[],
  stateDir?: string,
): Promise<void> {
  await withListLock(stateDir, identity, async () => {
    const name = serverEntryFor(identity);
    const valid = listedKeys({ v: 1, keys });
    if (valid.length === 0) await deleteEntry(keychain, name);
    else await writeEntry(keychain, name, { v: 1, keys: valid } satisfies LoginServerRecord);
  });
}

export async function listLoginKey(
  keychain: KeychainStore,
  identity: LoginIdentity,
  keyHash: string,
  stateDir?: string,
): Promise<boolean> {
  if (!LOGIN_KEY_HASH_PATTERN.test(keyHash)) return false;
  if ((await readListedLoginKeys(keychain, identity)).includes(keyHash)) return false;
  return withListLock(stateDir, identity, async () => {
    const name = serverEntryFor(identity);
    const keys = listedKeys(await readEntry<LoginServerRecord>(keychain, name));
    if (keys.includes(keyHash)) return false;
    keys.push(keyHash);
    await writeEntry(keychain, name, { v: 1, keys } satisfies LoginServerRecord);
    return true;
  });
}

export async function unlistLoginKey(
  keychain: KeychainStore,
  identity: LoginIdentity,
  keyHash: string,
  stateDir?: string,
): Promise<void> {
  await withListLock(stateDir, identity, async () => {
    const name = serverEntryFor(identity);
    const record = await readEntry<LoginServerRecord>(keychain, name);
    if (!record || record.v !== 1 || !Array.isArray(record.keys)) return;
    const keys = listedKeys(record);
    const next = keys.filter((key) => key !== keyHash);
    if (next.length === keys.length) return;
    if (next.length === 0) await deleteEntry(keychain, name);
    else await writeEntry(keychain, name, { v: 1, keys: next } satisfies LoginServerRecord);
  });
}
