import {
  discoverOAuthServerInfo,
  type AuthorizationServerMetadata,
  type OAuthServerInfo,
  type SdkLogger,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { CheckedFetch, KeychainStore } from "../link.ts";
import { deleteEntry, readEntry, writeEntry } from "./entries.ts";
import {
  issuerEntryName,
  issuerKeyHash,
  keyEntryName,
  type LoginIssuerRecord,
  type LoginKeyRecord,
} from "./identity.ts";
import { assertResourceMatchesServer, assertSafeLoginUrl, registerSecretFields } from "./urls.ts";

export const SILENT_LOGGER: SdkLogger = {};
const MAX_ISSUERS_TRACKED = 16;

export function wrapSecretFetch(baseFetch: CheckedFetch): CheckedFetch {
  return async (url, init) => {
    const safeUrl = assertSafeLoginUrl(url, "The login request address");
    const response = await baseFetch(safeUrl, init);
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("json")) {
      try {
        const cloned = await response.clone().json();
        registerSecretFields(cloned);
      } catch {}
    }
    return response;
  };
}

export function expiresAtFromTokens(tokens: StoredOAuthTokens, nowMs: number): number | undefined {
  const ttl = tokens.expires_in;
  if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) return undefined;
  return nowMs + ttl * 1000;
}

export function registerRecordSecrets(record: LoginIssuerRecord | undefined): void {
  if (!record) return;
  registerSecretFields(record.client);
  registerSecretFields(record.tokens);
}

export function getRevocationEndpoint(metadata: AuthorizationServerMetadata | undefined): string | undefined {
  if (!metadata || !("revocation_endpoint" in metadata)) return undefined;
  return typeof metadata.revocation_endpoint === "string" ? metadata.revocation_endpoint : undefined;
}

export function assertMetadataEndpoints(metadata: AuthorizationServerMetadata | undefined, requireAuth = false): void {
  if (!metadata) return;
  if (metadata.token_endpoint) {
    assertSafeLoginUrl(metadata.token_endpoint, "The login server's token endpoint");
  }
  if (metadata.registration_endpoint) {
    assertSafeLoginUrl(metadata.registration_endpoint, "The login server's registration endpoint");
  }
  const revocationEndpoint = getRevocationEndpoint(metadata);
  if (revocationEndpoint) {
    assertSafeLoginUrl(revocationEndpoint, "The login server's logout endpoint");
  }
  if (requireAuth || metadata.authorization_endpoint) {
    assertSafeLoginUrl(metadata.authorization_endpoint, "The login page address");
  }
}

export async function discoverCheckedServerInfo(
  serverUrl: URL,
  fetchFn: CheckedFetch,
): Promise<OAuthServerInfo> {
  const info = await discoverOAuthServerInfo(serverUrl, { fetchFn });
  if (info.resourceMetadata?.resource !== undefined) {
    assertResourceMatchesServer(serverUrl, info.resourceMetadata.resource);
  }
  assertSafeLoginUrl(info.authorizationServerUrl, "The login server address");
  assertMetadataEndpoints(info.authorizationServerMetadata);
  return info;
}

export async function readCurrentLogin(
  keychain: KeychainStore,
  keyHash: string,
): Promise<{ keyRecord: LoginKeyRecord; issuerRecord: LoginIssuerRecord } | undefined> {
  const keyRecord = await readEntry<LoginKeyRecord>(keychain, keyEntryName(keyHash));
  if (!keyRecord || keyRecord.v !== 1 || typeof keyRecord.lastIssuer !== "string" || keyRecord.lastIssuer.length === 0) {
    return undefined;
  }
  const issuerRecord = await readEntry<LoginIssuerRecord>(
    keychain,
    issuerEntryName(keyHash, issuerKeyHash(keyRecord.lastIssuer)),
  );
  if (!issuerRecord || issuerRecord.v !== 1 || issuerRecord.issuer !== keyRecord.lastIssuer) {
    return undefined;
  }
  registerRecordSecrets(issuerRecord);
  return { keyRecord, issuerRecord };
}

export async function saveIssuerRecord(
  keychain: KeychainStore,
  keyHash: string,
  record: LoginIssuerRecord,
): Promise<void> {
  registerRecordSecrets(record);
  const hash = issuerKeyHash(record.issuer);
  await writeEntry(keychain, issuerEntryName(keyHash, hash), record);
  const prev = await readEntry<LoginKeyRecord>(keychain, keyEntryName(keyHash));
  const existing = prev?.v === 1 && Array.isArray(prev.issuers) ? prev.issuers.filter((x) => typeof x === "string") : [];
  const issuers = existing.includes(hash) ? existing : [...existing, hash].slice(-MAX_ISSUERS_TRACKED);
  const nextKey: LoginKeyRecord = { v: 1, lastIssuer: record.issuer, issuers };
  await writeEntry(keychain, keyEntryName(keyHash), nextKey);
}

export async function clearCurrentIssuer(keychain: KeychainStore, keyHash: string, issuer: string): Promise<void> {
  const hash = issuerKeyHash(issuer);
  await deleteEntry(keychain, issuerEntryName(keyHash, hash));
  const prev = await readEntry<LoginKeyRecord>(keychain, keyEntryName(keyHash));
  if (!prev || prev.v !== 1) return;
  const issuers = prev.issuers.filter((x) => x !== hash);
  if (issuers.length === 0) {
    await deleteEntry(keychain, keyEntryName(keyHash));
  } else {
    const next: LoginKeyRecord = {
      v: 1,
      ...(prev.lastIssuer !== issuer && prev.lastIssuer !== undefined ? { lastIssuer: prev.lastIssuer } : {}),
      issuers,
    };
    await writeEntry(keychain, keyEntryName(keyHash), next);
  }
}
