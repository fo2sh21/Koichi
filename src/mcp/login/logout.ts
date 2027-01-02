import type { CheckedFetch, KeychainStore } from "../link.ts";
import { deleteEntry, readEntry } from "./entries.ts";
import {
  issuerEntryName,
  issuerKeyHash,
  keyEntryName,
  loginIdentityKey,
  type LoginIdentity,
  type LoginIssuerRecord,
  type LoginKeyRecord,
} from "./identity.ts";
import { requireKeychain } from "./keychain.ts";
import { markLoggedOut, readCurrentLogin, withLoginLock } from "./provider-shared.ts";
import { readListedLoginKeys, unlistLoginKey } from "./server-index.ts";
import { assertSafeLoginUrl, isLoopbackHostname, storedLoginOrigins } from "./urls.ts";

const REVOKE_TIMEOUT_MS = 5_000;

export interface LogoutOfServerOptions {
  identity: LoginIdentity;
  fetch: CheckedFetch;
  keychain: KeychainStore | null;
  stateDir: string;
  say?: (message: string) => void;
}

export const UNCONFIRMED_LOGOUT_MESSAGE =
  "The login server did not confirm the logout, so the login may stay valid there until it expires.";

function parseStoredIssuerRecord(raw: unknown): LoginIssuerRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record["v"] !== 1 || typeof record["issuer"] !== "string" || record["issuer"].length === 0) return undefined;
  if (record["tokens"] !== undefined) {
    const tokens = record["tokens"];
    if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return undefined;
    const fields = tokens as Record<string, unknown>;
    if (fields["access_token"] !== undefined && typeof fields["access_token"] !== "string") return undefined;
    if (fields["refresh_token"] !== undefined && typeof fields["refresh_token"] !== "string") return undefined;
  }
  if (record["client"] !== undefined) {
    const client = record["client"];
    if (!client || typeof client !== "object" || Array.isArray(client)) return undefined;
    const fields = client as Record<string, unknown>;
    if (fields["client_id"] !== undefined && typeof fields["client_id"] !== "string") return undefined;
  }
  if (record["revocationEndpoint"] !== undefined && typeof record["revocationEndpoint"] !== "string") return undefined;
  if (record["origins"] !== undefined) {
    const origins = record["origins"];
    if (!Array.isArray(origins) || !origins.every((origin) => typeof origin === "string")) return undefined;
  }
  return raw as LoginIssuerRecord;
}

async function revokeBestEffort(
  fetchFn: CheckedFetch,
  record: LoginIssuerRecord,
  allowLoopback: boolean,
  attempted: Set<string>,
): Promise<boolean> {
  if (!record.revocationEndpoint) return false;
  let endpoint: URL;
  try {
    assertSafeLoginUrl(record.issuer, "The login server address", allowLoopback);
    endpoint = assertSafeLoginUrl(record.revocationEndpoint, "The logout endpoint", allowLoopback);
  } catch {
    return false;
  }
  if (!storedLoginOrigins(record.issuer, record.origins).has(endpoint.origin)) return false;
  const clientId = record.client?.client_id;
  const targets: Array<{ token: string; hint: string }> = [];
  const picked = new Set<string>();
  const refresh = record.tokens?.refresh_token;
  const access = record.tokens?.access_token;
  if (refresh && !attempted.has(refresh)) {
    targets.push({ token: refresh, hint: "refresh_token" });
    picked.add(refresh);
  }
  if (access && !attempted.has(access) && !picked.has(access)) {
    targets.push({ token: access, hint: "access_token" });
  }
  if (targets.length === 0) return false;
  for (const target of targets) attempted.add(target.token);

  let failed = false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REVOKE_TIMEOUT_MS);
  timer.unref?.();
  try {
    for (const target of targets) {
      const body = new URLSearchParams({ token: target.token, token_type_hint: target.hint });
      if (clientId) body.set("client_id", clientId);
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: controller.signal,
      }).catch(() => undefined);
      if (!response) {
        failed = true;
        continue;
      }
      if (response.status < 200 || response.status >= 300) failed = true;
      if (response.body) await response.body.cancel().catch(() => {});
    }
  } finally {
    clearTimeout(timer);
  }
  return failed;
}

function loopbackAllowedFor(record: LoginIssuerRecord, fallback: boolean): boolean {
  try {
    return isLoopbackHostname(new URL(record.issuer).hostname);
  } catch {
    return fallback;
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

interface KeyLogoutResult {
  keyHash: string;
  hadLogin: boolean;
  errors: Error[];
}

export async function logoutOfServer(opts: LogoutOfServerOptions): Promise<number> {
  const keychain = requireKeychain(opts.keychain);
  const currentKeyHash = loginIdentityKey(opts.identity);
  const fallbackLoopback = (() => {
    try {
      return isLoopbackHostname(new URL(opts.identity.address).hostname);
    } catch {
      return false;
    }
  })();
  const revokedTokens = new Set<string>();
  let revocationFailed = false;

  const logoutKey = async (keyHash: string): Promise<KeyLogoutResult> => {
    const keyErrors: Error[] = [];
    let hadLogin = false;
    let snapshotIssuer: string | undefined;
    try {
      const snapshot = await readCurrentLogin(keychain, keyHash);
      if (snapshot) {
        snapshotIssuer = snapshot.issuerRecord.issuer;
        const valid = parseStoredIssuerRecord(snapshot.issuerRecord);
        if (valid) {
          if (
            await revokeBestEffort(
              opts.fetch,
              valid,
              loopbackAllowedFor(valid, fallbackLoopback),
              revokedTokens,
            )
          ) {
            revocationFailed = true;
          }
        }
      }
      await withLoginLock(opts.stateDir, keyHash, async () => {
        try {
          const keyRecord = await readEntry<LoginKeyRecord>(keychain, keyEntryName(keyHash));
          const issuerHashes = new Set<string>();
          if (keyRecord?.v === 1) {
            hadLogin = true;
            if (Array.isArray(keyRecord.issuers)) {
              for (const hash of keyRecord.issuers) {
                if (typeof hash === "string" && hash.length > 0) issuerHashes.add(hash);
              }
            }
            if (typeof keyRecord.lastIssuer === "string" && keyRecord.lastIssuer.length > 0) {
              issuerHashes.add(issuerKeyHash(keyRecord.lastIssuer));
            }
          }
          if (snapshotIssuer !== undefined) {
            hadLogin = true;
            issuerHashes.add(issuerKeyHash(snapshotIssuer));
          }
          const current = await readCurrentLogin(keychain, keyHash);
          if (current) {
            hadLogin = true;
            issuerHashes.add(issuerKeyHash(current.issuerRecord.issuer));
          }
          const records: LoginIssuerRecord[] = [];
          for (const hash of issuerHashes) {
            const raw = await readEntry<unknown>(keychain, issuerEntryName(keyHash, hash));
            const record = parseStoredIssuerRecord(raw);
            if (record) records.push(record);
          }
          await Promise.all(
            records.map(async (record) => {
              if (
                await revokeBestEffort(opts.fetch, record, loopbackAllowedFor(record, fallbackLoopback), revokedTokens)
              ) {
                revocationFailed = true;
              }
            }),
          );
          let issuersGone = true;
          for (const hash of issuerHashes) {
            try {
              await deleteEntry(keychain, issuerEntryName(keyHash, hash));
            } catch (err) {
              issuersGone = false;
              keyErrors.push(toError(err));
            }
          }
          if (issuersGone) {
            try {
              await deleteEntry(keychain, keyEntryName(keyHash));
            } catch (err) {
              keyErrors.push(toError(err));
            }
          }
          if (keyErrors.length === 0) {
            try {
              await unlistLoginKey(keychain, opts.identity, keyHash, opts.stateDir);
            } catch (err) {
              keyErrors.push(toError(err));
            }
          }
        } finally {
          markLoggedOut(keyHash);
        }
      });
    } catch (err) {
      keyErrors.push(toError(err));
    }
    return { keyHash, hadLogin, errors: keyErrors };
  };

  const errors: Error[] = [];
  const skippedKeys = new Set<string>();
  let removed = 0;
  for (let round = 0; round < 3; round++) {
    const listed = await readListedLoginKeys(keychain, opts.identity);
    const candidates = new Set<string>(listed);
    if (round === 0) candidates.add(currentKeyHash);
    const keyHashes = [...candidates].filter((keyHash) => !skippedKeys.has(keyHash));
    if (keyHashes.length === 0) break;
    const results = await Promise.all(keyHashes.map((keyHash) => logoutKey(keyHash)));
    for (const result of results) {
      if (result.errors.length === 0) {
        if (result.hadLogin) removed += 1;
      } else {
        errors.push(...result.errors);
        skippedKeys.add(result.keyHash);
      }
    }
  }
  if (revocationFailed) opts.say?.(UNCONFIRMED_LOGOUT_MESSAGE);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new Error("Could not remove every saved login for this server.");
  return removed;
}
