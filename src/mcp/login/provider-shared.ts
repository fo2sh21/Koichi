import {
  OAuthError,
  RegistrationRejectedError,
  discoverOAuthServerInfo,
  type AuthorizationServerMetadata,
  type OAuthServerInfo,
  type SdkLogger,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { CheckedFetch, KeychainStore } from "../link.ts";
import { GrowingBytes } from "../../net/response-body.ts";
import { deleteEntry, readEntry, writeEntry } from "./entries.ts";
import {
  issuerEntryName,
  issuerKeyHash,
  keyEntryName,
  type LoginIdentity,
  type LoginIssuerRecord,
  type LoginKeyRecord,
} from "./identity.ts";
import { withAsyncStateLock } from "./lock.ts";
import { listLoginKey, unlistLoginKey } from "./server-index.ts";
import {
  assertResourceMatchesServer,
  assertSafeLoginUrl,
  registerSecretFields,
  registerSecretFieldsFromText,
} from "./urls.ts";

const OAUTH_ERROR_CODE_PATTERN = /^[a-z_]{1,40}$/;

export function formatSdkLoginError(err: unknown): string | undefined {
  if (err instanceof RegistrationRejectedError) {
    const status = Number.isInteger(err.status) && err.status >= 100 && err.status <= 599 ? err.status : undefined;
    let code: string | undefined;
    try {
      const parsed: unknown = JSON.parse(err.body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawCode = (parsed as Record<string, unknown>)["error"];
        if (typeof rawCode === "string" && OAUTH_ERROR_CODE_PATTERN.test(rawCode)) code = rawCode;
      }
    } catch {}
    if (status !== undefined && code) return `The login server rejected app registration (HTTP ${status}, ${code}).`;
    if (status !== undefined) return `The login server rejected app registration (HTTP ${status}).`;
    if (code) return `The login server rejected app registration (${code}).`;
    return "The login server rejected app registration.";
  }
  if (err instanceof OAuthError) {
    const status = /^HTTP (\d{3}):/.exec(err.message)?.[1];
    const code = typeof err.code === "string" && OAUTH_ERROR_CODE_PATTERN.test(err.code) ? err.code : undefined;
    if (status && code) return `The login server rejected the request (HTTP ${status}, ${code}).`;
    if (status) return `The login server rejected the request (HTTP ${status}).`;
    if (code) return `The login server rejected the request (${code}).`;
    return "The login server rejected the request.";
  }
  if (
    err instanceof SyntaxError ||
    (err instanceof Error && (err.name === "ZodError" || err.message.includes("Raw body:")))
  ) {
    const status = err instanceof Error ? /^HTTP (\d{3}):/.exec(err.message)?.[1] : undefined;
    return status
      ? `The login server sent an unexpected answer (HTTP ${status}).`
      : "The login server sent an unexpected answer.";
  }
  return undefined;
}

export const SILENT_LOGGER: SdkLogger = {};
export const LOGIN_FETCH_TIMEOUT_MS = 30_000;
const MAX_LOGIN_RESPONSE_BYTES = 1024 * 1024;
const MAX_ISSUERS_TRACKED = 16;
const logoutEpochByKey = new Map<string, number>();

export function getLogoutEpoch(keyHash: string): number {
  return logoutEpochByKey.get(keyHash) ?? 0;
}

export function markLoggedOut(keyHash: string): void {
  logoutEpochByKey.set(keyHash, getLogoutEpoch(keyHash) + 1);
}

export interface SecretFetchOptions {
  allowLoopback?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function withLoginLock<T>(stateDir: string, keyHash: string, fn: () => Promise<T>): Promise<T> {
  return withAsyncStateLock(
    stateDir,
    `mcp-login-${keyHash.slice(0, 16)}.lock`,
    "another Koichi process is updating this login; try again in a moment",
    fn,
  );
}

async function readBoundedBody(response: Response, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new GrowingBytes();
  if (!response.body) return bytes.bytes();
  const reader = response.body.getReader();
  let finished = false;
  try {
    for (;;) {
      if (signal.aborted) throw signal.reason ?? new Error("the login request timed out");
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!bytes.append(value, MAX_LOGIN_RESPONSE_BYTES)) {
        throw new Error("the login server sent too much data");
      }
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return bytes.bytes();
}

function isNullBodyStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304;
}

export function wrapSecretFetch(baseFetch: CheckedFetch, opts: SecretFetchOptions = {}): CheckedFetch {
  const allowLoopback = opts.allowLoopback ?? true;
  const timeoutMs = opts.timeoutMs ?? LOGIN_FETCH_TIMEOUT_MS;
  return async (url, init) => {
    const safeUrl = assertSafeLoginUrl(url, "The login request address", allowLoopback);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("the login server did not answer in time"));
    }, timeoutMs);
    timer.unref?.();
    const loginSignal = opts.signal;
    const onLoginAbort = () => {
      controller.abort(loginSignal?.reason ?? new Error("Login was cancelled."));
    };
    if (loginSignal?.aborted) {
      clearTimeout(timer);
      onLoginAbort();
      throw controller.signal.reason;
    }
    loginSignal?.addEventListener("abort", onLoginAbort, { once: true });
    const callerSignal = init?.signal ?? undefined;
    const onCallerAbort = () => {
      controller.abort(callerSignal?.reason ?? new Error("login request was cancelled"));
    };
    try {
      if (callerSignal?.aborted) {
        onCallerAbort();
        throw controller.signal.reason;
      }
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
      const response = await baseFetch(safeUrl, { ...init, signal: controller.signal });
      let body: Uint8Array<ArrayBuffer> | null = null;
      if (!isNullBodyStatus(response.status)) {
        body = await readBoundedBody(response, controller.signal);
      } else if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      if (body && body.byteLength > 0) {
        registerSecretFieldsFromText(Buffer.from(body).toString("utf8"));
      }
      const headers = new Headers(response.headers);
      if (headers.has("content-encoding")) {
        headers.delete("content-encoding");
        headers.delete("content-length");
      }
      return new Response(body, { status: response.status, statusText: response.statusText, headers });
    } catch (err) {
      if (timedOut) throw new Error("the login server did not answer in time");
      throw err;
    } finally {
      clearTimeout(timer);
      loginSignal?.removeEventListener("abort", onLoginAbort);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  };
}

const MAX_LOGIN_DATE_MS = 8_640_000_000_000_000;

function storedExpiryValue(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value <= MAX_LOGIN_DATE_MS ? value : undefined;
}

export function expiresInMsFromTokens(tokens: StoredOAuthTokens): number | undefined {
  const ttl = tokens.expires_in;
  if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) return undefined;
  const ms = ttl * 1000;
  if (!Number.isFinite(ms) || ms > MAX_LOGIN_DATE_MS) return undefined;
  return ms;
}

export function expiresAtFromTokens(tokens: StoredOAuthTokens, nowMs: number): number | undefined {
  const ttlMs = expiresInMsFromTokens(tokens);
  if (ttlMs === undefined) return undefined;
  const at = nowMs + ttlMs;
  if (!Number.isFinite(at) || at > MAX_LOGIN_DATE_MS) return undefined;
  return at;
}

export function renewBeforeMs(
  record: Pick<LoginIssuerRecord, "expiresInMs" | "tokens">,
  maxLeadMs: number,
): number {
  const ttlMs = record.expiresInMs ?? (record.tokens ? expiresInMsFromTokens(record.tokens) : undefined);
  if (ttlMs === undefined) return maxLeadMs;
  return Math.min(maxLeadMs, ttlMs * 0.2);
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

export function assertMetadataEndpoints(
  metadata: AuthorizationServerMetadata | undefined,
  allowLoopback: boolean,
  needsLoginPage = false,
  authorizationServerUrl?: string | URL,
): void {
  if (!metadata) return;
  const issuerRef = metadata.issuer ?? authorizationServerUrl;
  if (issuerRef !== undefined) assertSafeLoginUrl(issuerRef, "The login server address", allowLoopback);
  if (metadata.token_endpoint) {
    assertSafeLoginUrl(metadata.token_endpoint, "The login server's token endpoint", allowLoopback);
  }
  if (metadata.registration_endpoint) {
    assertSafeLoginUrl(metadata.registration_endpoint, "The login server's registration endpoint", allowLoopback);
  }
  const revocationEndpoint = getRevocationEndpoint(metadata);
  if (revocationEndpoint) {
    assertSafeLoginUrl(revocationEndpoint, "The login server's logout endpoint", allowLoopback);
  }
  if (needsLoginPage || metadata.authorization_endpoint) {
    assertSafeLoginUrl(metadata.authorization_endpoint, "The login page address", allowLoopback);
  }
}

export async function discoverCheckedServerInfo(
  serverUrl: URL,
  fetchFn: CheckedFetch,
  allowLoopback: boolean,
): Promise<OAuthServerInfo> {
  const info = await discoverOAuthServerInfo(serverUrl, { fetchFn });
  if (info.resourceMetadata?.resource !== undefined) {
    assertResourceMatchesServer(serverUrl, info.resourceMetadata.resource);
  }
  assertSafeLoginUrl(info.authorizationServerUrl, "The login server address", allowLoopback);
  assertMetadataEndpoints(info.authorizationServerMetadata, allowLoopback, false, info.authorizationServerUrl);
  return info;
}

export async function readCurrentLogin(
  keychain: KeychainStore,
  keyHash: string,
  identity?: LoginIdentity,
  stateDir?: string,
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
  const { expiresAt: rawExpiresAt, expiresInMs: rawExpiresInMs, ...rest } = issuerRecord;
  const expiresAt = storedExpiryValue(rawExpiresAt);
  const expiresInMs = storedExpiryValue(rawExpiresInMs);
  const normalized: LoginIssuerRecord = {
    ...rest,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(expiresInMs !== undefined ? { expiresInMs } : {}),
  };
  registerRecordSecrets(normalized);
  if (identity) {
    try {
      await listLoginKey(keychain, identity, keyHash, stateDir);
    } catch {}
  }
  return { keyRecord, issuerRecord: normalized };
}

export async function saveIssuerRecord(
  keychain: KeychainStore,
  keyHash: string,
  record: LoginIssuerRecord,
): Promise<void> {
  registerRecordSecrets(record);
  const hash = issuerKeyHash(record.issuer);
  const prev = await readEntry<LoginKeyRecord>(keychain, keyEntryName(keyHash));
  const existing =
    prev?.v === 1 && Array.isArray(prev.issuers)
      ? prev.issuers.filter((x) => typeof x === "string" && x.length > 0)
      : [];
  const isNewIssuer = !existing.includes(hash);
  const prevLastHash =
    typeof prev?.lastIssuer === "string" && prev.lastIssuer.length > 0 ? issuerKeyHash(prev.lastIssuer) : undefined;
  const ordered = isNewIssuer
    ? [
        ...existing.filter((x) => x !== prevLastHash),
        ...(prevLastHash && existing.includes(prevLastHash) ? [prevLastHash] : []),
        hash,
      ]
    : existing;
  const evicted = ordered.length > MAX_ISSUERS_TRACKED ? ordered.slice(0, ordered.length - MAX_ISSUERS_TRACKED) : [];
  const kept = ordered.slice(-MAX_ISSUERS_TRACKED);

  for (const oldHash of evicted) {
    if (oldHash !== hash && oldHash !== prevLastHash) {
      await deleteEntry(keychain, issuerEntryName(keyHash, oldHash));
    }
  }

  let wrotePending = false;
  if (isNewIssuer || evicted.length > 0) {
    const pendingKey: LoginKeyRecord = {
      v: 1,
      ...(prev?.lastIssuer !== undefined ? { lastIssuer: prev.lastIssuer } : {}),
      issuers: kept,
    };
    await writeEntry(keychain, keyEntryName(keyHash), pendingKey);
    wrotePending = true;
  }

  try {
    await writeEntry(keychain, issuerEntryName(keyHash, hash), record);
  } catch (err) {
    if (wrotePending && isNewIssuer) {
      try {
        await deleteEntry(keychain, issuerEntryName(keyHash, hash));
        const restoreIssuers = existing.filter((x) => x !== hash && !evicted.includes(x));
        if (restoreIssuers.length === 0 && prev?.lastIssuer === undefined) {
          await deleteEntry(keychain, keyEntryName(keyHash));
        } else {
          const restoreKey: LoginKeyRecord = {
            v: 1,
            ...(prev?.lastIssuer !== undefined ? { lastIssuer: prev.lastIssuer } : {}),
            issuers: restoreIssuers,
          };
          await writeEntry(keychain, keyEntryName(keyHash), restoreKey);
        }
      } catch {}
    }
    throw err;
  }

  if (prev?.lastIssuer !== record.issuer) {
    const nextKey: LoginKeyRecord = { v: 1, lastIssuer: record.issuer, issuers: kept };
    await writeEntry(keychain, keyEntryName(keyHash), nextKey);
  }
}

export async function clearCurrentIssuer(
  keychain: KeychainStore,
  keyHash: string,
  issuer: string,
  identity?: LoginIdentity,
  stateDir?: string,
): Promise<void> {
  const hash = issuerKeyHash(issuer);
  await deleteEntry(keychain, issuerEntryName(keyHash, hash));
  const prev = await readEntry<LoginKeyRecord>(keychain, keyEntryName(keyHash));
  if (!prev || prev.v !== 1) return;
  const issuers = prev.issuers.filter((x) => x !== hash);
  if (issuers.length === 0) {
    await deleteEntry(keychain, keyEntryName(keyHash));
    if (identity) {
      try {
        await unlistLoginKey(keychain, identity, keyHash, stateDir);
      } catch {}
    }
  } else {
    const next: LoginKeyRecord = {
      v: 1,
      ...(prev.lastIssuer !== issuer && prev.lastIssuer !== undefined ? { lastIssuer: prev.lastIssuer } : {}),
      issuers,
    };
    await writeEntry(keychain, keyEntryName(keyHash), next);
  }
}
