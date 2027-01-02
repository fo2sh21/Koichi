import {
  InsecureTokenEndpointError,
  IssuerMismatchError,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  type AuthorizationServerMetadata,
  type OAuthServerInfo,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { McpNeedsLogin, type CheckedFetch, type KeychainStore, type McpLogin } from "../link.ts";
import { loginIdentityKey, type LoginIdentity, type LoginIssuerRecord } from "./identity.ts";
import { NoKeychainError, requireKeychain } from "./keychain.ts";
import {
  clearCurrentIssuer,
  discoverCheckedServerInfo,
  expiresAtFromTokens,
  expiresInMsFromTokens,
  formatSdkLoginError,
  getLogoutEpoch,
  getRevocationEndpoint,
  markLoggedOut,
  readCurrentLogin,
  renewBeforeMs,
  saveIssuerRecord,
  withLoginLock,
  wrapSecretFetch,
} from "./provider-shared.ts";
import {
  assertResourceMatchesServer,
  assertSafeLoginUrl,
  assertUsableLoginValues,
  cleanMessageText,
  isLoopbackHostname,
  registerSecretFields,
  scrubErrorMessage,
  storedLoginOrigins,
} from "./urls.ts";

export { createInteractiveProvider } from "./interactive-provider.ts";
export type { InteractiveLoginProvider, InteractiveProviderOptions } from "./interactive-provider.ts";
export {
  LOGIN_FETCH_TIMEOUT_MS,
  discoverCheckedServerInfo,
  readCurrentLogin,
  withLoginLock,
  wrapSecretFetch,
} from "./provider-shared.ts";

export const KEYCHAIN_RECHECK_MS = 5_000;
export const RENEW_BEFORE_MS = 60_000;

const inFlightByStore = new WeakMap<KeychainStore, Map<string, Promise<void>>>();

function getFlightMap(store: KeychainStore): Map<string, Promise<void>> {
  let map = inFlightByStore.get(store);
  if (!map) {
    map = new Map();
    inFlightByStore.set(store, map);
  }
  return map;
}

export interface QuietLoginOptions {
  identity: LoginIdentity;
  fetch: CheckedFetch;
  keychain: KeychainStore | null;
  stateDir: string;
  now?: () => number;
}

export function createQuietLogin(opts: QuietLoginOptions): McpLogin {
  const serverUrl = assertSafeLoginUrl(opts.identity.address, "The server address", true);
  const allowLoopback = isLoopbackHostname(serverUrl.hostname);
  const keyHash = loginIdentityKey(opts.identity);
  const secretFetch = wrapSecretFetch(opts.fetch, { allowLoopback });
  const now = opts.now ?? Date.now;

  let lastReadAt = -Infinity;
  let cached: LoginIssuerRecord | undefined;
  let lastReturnedAccess: string | undefined;
  let seenLogoutEpoch = getLogoutEpoch(keyHash);

  const loadCache = async (force = false): Promise<LoginIssuerRecord | undefined> => {
    const epoch = getLogoutEpoch(keyHash);
    if (epoch !== seenLogoutEpoch) {
      cached = undefined;
      lastReturnedAccess = undefined;
      lastReadAt = -Infinity;
      seenLogoutEpoch = epoch;
    }
    const t = now();
    if (!force && t - lastReadAt < KEYCHAIN_RECHECK_MS) return cached;
    const store = requireKeychain(opts.keychain);
    const current = await readCurrentLogin(store, keyHash, opts.identity, opts.stateDir);
    cached = current?.issuerRecord;
    lastReadAt = now();
    seenLogoutEpoch = getLogoutEpoch(keyHash);
    return cached;
  };

  const runRenew = async (beforeAccess: string | undefined): Promise<void> => {
    const store = requireKeychain(opts.keychain);
    const current = await readCurrentLogin(store, keyHash, opts.identity, opts.stateDir);
    if (!current) {
      cached = undefined;
      lastReturnedAccess = undefined;
      lastReadAt = now();
      seenLogoutEpoch = getLogoutEpoch(keyHash);
      throw new McpNeedsLogin(opts.identity.server);
    }
    const { issuerRecord } = current;
    if (!issuerRecord.tokens?.refresh_token || !issuerRecord.client) {
      throw new McpNeedsLogin(opts.identity.server);
    }
    if (
      beforeAccess !== undefined &&
      issuerRecord.tokens.access_token !== beforeAccess &&
      (issuerRecord.expiresAt === undefined || issuerRecord.expiresAt > now())
    ) {
      cached = issuerRecord;
      lastReadAt = now();
      seenLogoutEpoch = getLogoutEpoch(keyHash);
      return;
    }

    const newHostError = (host: string) =>
      new McpNeedsLogin(
        opts.identity.server,
        `Server "${opts.identity.server}" now sends its login to ${cleanMessageText(host)}; run "koichi mcp login ${opts.identity.server}".`,
      );
    assertSafeLoginUrl(issuerRecord.issuer, "The login server address", allowLoopback);
    const allowedOrigins = storedLoginOrigins(issuerRecord.issuer, issuerRecord.origins);
    // Kept outside the fetch error: discovery may swallow a failed request and go on.
    let refusedHost: string | undefined;
    const knownHostFetch: CheckedFetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.origin !== serverUrl.origin && !allowedOrigins.has(target.origin)) {
        refusedHost ??= target.host;
        throw newHostError(target.host);
      }
      return secretFetch(url, init);
    };
    let info: OAuthServerInfo;
    try {
      info = await discoverCheckedServerInfo(serverUrl, knownHostFetch, allowLoopback);
      if (refusedHost !== undefined) throw newHostError(refusedHost);
    } catch (err) {
      if (refusedHost !== undefined) throw newHostError(refusedHost);
      if (err instanceof IssuerMismatchError) {
        throw new McpNeedsLogin(
          opts.identity.server,
          `Server "${opts.identity.server}" returned mismatched login metadata; run "koichi mcp login ${opts.identity.server}".`,
        );
      }
      if (err instanceof InsecureTokenEndpointError) {
        throw new Error(`The login server for "${opts.identity.server}" does not use HTTPS.`);
      }
      const sdkMessage = formatSdkLoginError(err);
      if (sdkMessage) throw new Error(sdkMessage);
      throw new Error(scrubErrorMessage(err, `Could not reach the login server for "${opts.identity.server}".`));
    }

    const resolvedIssuer = info.authorizationServerMetadata?.issuer ?? info.authorizationServerUrl;
    if (resolvedIssuer !== issuerRecord.issuer) {
      throw new McpNeedsLogin(
        opts.identity.server,
        `Server "${opts.identity.server}" changed its login issuer; run "koichi mcp login ${opts.identity.server}".`,
      );
    }

    const tokenEndpoint =
      info.authorizationServerMetadata?.token_endpoint ??
      issuerRecord.tokenEndpoint ??
      new URL("/token", info.authorizationServerUrl).href;
    const tokenEndpointUrl = assertSafeLoginUrl(tokenEndpoint, "The login server's token endpoint", allowLoopback);
    if (!allowedOrigins.has(tokenEndpointUrl.origin)) {
      throw newHostError(tokenEndpointUrl.host);
    }

    const metadata = info.authorizationServerMetadata;
    const resource = info.resourceMetadata?.resource ?? issuerRecord.resource;
    if (resource !== undefined) assertResourceMatchesServer(serverUrl, resource);

    let renewed: Awaited<ReturnType<typeof refreshAuthorization>>;
    try {
      const refreshMetadata =
        metadata ?? ({ issuer: issuerRecord.issuer, token_endpoint: tokenEndpointUrl.href } as AuthorizationServerMetadata);
      renewed = await refreshAuthorization(info.authorizationServerUrl, {
        metadata: refreshMetadata,
        clientInformation: issuerRecord.client,
        refreshToken: issuerRecord.tokens.refresh_token,
        ...(resource ? { resource } : {}),
        fetchFn: secretFetch,
      });
    } catch (err) {
      if (
        err instanceof OAuthError &&
        (err.code === OAuthErrorCode.InvalidGrant ||
          err.code === OAuthErrorCode.InvalidClient ||
          err.code === OAuthErrorCode.UnauthorizedClient)
      ) {
        await clearCurrentIssuer(store, keyHash, issuerRecord.issuer, opts.identity, opts.stateDir);
        markLoggedOut(keyHash);
        cached = undefined;
        lastReturnedAccess = undefined;
        lastReadAt = now();
        seenLogoutEpoch = getLogoutEpoch(keyHash);
        throw new McpNeedsLogin(opts.identity.server);
      }
      if (err instanceof InsecureTokenEndpointError) {
        throw new Error(`The login server for "${opts.identity.server}" does not use HTTPS.`);
      }
      const sdkMessage = formatSdkLoginError(err);
      if (sdkMessage) throw new Error(sdkMessage);
      throw new Error(scrubErrorMessage(err, `Could not renew login for "${opts.identity.server}".`));
    }

    registerSecretFields(renewed);
    assertUsableLoginValues(renewed);
    const stamped: StoredOAuthTokens = {
      ...renewed,
      refresh_token: renewed.refresh_token ?? issuerRecord.tokens.refresh_token,
      issuer: issuerRecord.issuer,
    };
    let revocationEndpoint = issuerRecord.revocationEndpoint;
    if (metadata) {
      const rawRevocationEndpoint = getRevocationEndpoint(metadata);
      if (rawRevocationEndpoint === undefined) {
        revocationEndpoint = undefined;
      } else {
        try {
          const revUrl = assertSafeLoginUrl(rawRevocationEndpoint, "The login server's logout endpoint", allowLoopback);
          if (allowedOrigins.has(revUrl.origin)) revocationEndpoint = revUrl.href;
        } catch {}
      }
    }
    const {
      revocationEndpoint: _savedRevocationEndpoint,
      expiresAt: _savedExpiresAt,
      expiresInMs: _savedExpiresInMs,
      ...recordBase
    } = issuerRecord;
    const renewedExpiresAt = expiresAtFromTokens(stamped, now());
    const renewedExpiresInMs = renewedExpiresAt === undefined ? undefined : expiresInMsFromTokens(stamped);
    const nextRecord: LoginIssuerRecord = {
      ...recordBase,
      tokens: stamped,
      ...(renewedExpiresAt !== undefined ? { expiresAt: renewedExpiresAt } : {}),
      ...(renewedExpiresInMs !== undefined ? { expiresInMs: renewedExpiresInMs } : {}),
      ...(metadata?.token_endpoint ? { tokenEndpoint: metadata.token_endpoint } : {}),
      ...(revocationEndpoint ? { revocationEndpoint } : {}),
      ...(metadata?.token_endpoint_auth_methods_supported
        ? { tokenEndpointAuthMethodsSupported: metadata.token_endpoint_auth_methods_supported }
        : {}),
      ...(metadata?.authorization_response_iss_parameter_supported !== undefined
        ? { authorizationResponseIssParameterSupported: metadata.authorization_response_iss_parameter_supported }
        : {}),
      ...(resource ? { resource } : {}),
    };

    // Persist rotated refresh value before the new access value is ever returned.
    await saveIssuerRecord(store, keyHash, nextRecord);
    cached = nextRecord;
    lastReadAt = now();
    seenLogoutEpoch = getLogoutEpoch(keyHash);
  };

  const renew = async (): Promise<void> => {
    const store = requireKeychain(opts.keychain);
    const flights = getFlightMap(store);
    const existing = flights.get(keyHash);
    if (existing) {
      await existing;
      await loadCache(true);
      return;
    }
    let beforeAccess = lastReturnedAccess ?? cached?.tokens?.access_token;
    if (beforeAccess === undefined) {
      try {
        const snapshot = await readCurrentLogin(store, keyHash, opts.identity, opts.stateDir);
        beforeAccess = snapshot?.issuerRecord.tokens?.access_token;
      } catch {}
    }
    const task = withLoginLock(opts.stateDir, keyHash, () => runRenew(beforeAccess));
    flights.set(keyHash, task);
    try {
      await task;
    } finally {
      if (flights.get(keyHash) === task) flights.delete(keyHash);
    }
  };

  const access = async (): Promise<string | undefined> => {
    let record: LoginIssuerRecord | undefined;
    try {
      record = await loadCache();
    } catch (err) {
      // A server may need no login at all. One that does answers 401, and renew() then reports the missing keychain.
      if (!(err instanceof NoKeychainError) || cached) throw err;
      lastReadAt = now();
      return undefined;
    }
    if (!record?.tokens?.access_token) return undefined;
    if (
      record.expiresAt !== undefined &&
      record.expiresAt - now() <= renewBeforeMs(record, RENEW_BEFORE_MS)
    ) {
      try {
        await renew();
      } catch (err) {
        if (err instanceof McpNeedsLogin || record.expiresAt <= now()) throw err;
        lastReturnedAccess = record.tokens.access_token;
        return lastReturnedAccess;
      }
      const updated = cached?.tokens?.access_token;
      if (updated) lastReturnedAccess = updated;
      return updated;
    }
    lastReturnedAccess = record.tokens.access_token;
    return record.tokens.access_token;
  };

  return { access, renew };
}
