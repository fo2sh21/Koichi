import {
  InsecureTokenEndpointError,
  IssuerMismatchError,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  type OAuthClientInformationContext,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthServerInfo,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { McpNeedsLogin, type CheckedFetch, type KeychainStore, type McpLogin } from "../link.ts";
import { loginIdentityKey, type LoginIdentity, type LoginIssuerRecord } from "./identity.ts";
import { requireKeychain } from "./keychain.ts";
import { withAsyncStateLock } from "./lock.ts";
import {
  SILENT_LOGGER,
  clearCurrentIssuer,
  discoverCheckedServerInfo,
  expiresAtFromTokens,
  getRevocationEndpoint,
  readCurrentLogin,
  saveIssuerRecord,
  wrapSecretFetch,
} from "./provider-shared.ts";
import {
  assertResourceMatchesServer,
  assertSafeLoginUrl,
  registerSecretFields,
  scrubErrorMessage,
} from "./urls.ts";

export { createInteractiveProvider } from "./interactive-provider.ts";
export type { InteractiveLoginProvider, InteractiveProviderOptions } from "./interactive-provider.ts";
export { discoverCheckedServerInfo, readCurrentLogin, wrapSecretFetch } from "./provider-shared.ts";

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
  stateDir?: string;
  now?: () => number;
}

export interface QuietLogin extends McpLogin {
  readonly provider: OAuthClientProvider;
}

export function createQuietLogin(opts: QuietLoginOptions): QuietLogin {
  const serverUrl = assertSafeLoginUrl(opts.identity.address, "The server address");
  const keyHash = loginIdentityKey(opts.identity);
  const secretFetch = wrapSecretFetch(opts.fetch);
  const now = opts.now ?? Date.now;

  let lastReadAt = -Infinity;
  let cached: LoginIssuerRecord | undefined;
  let lastReturnedAccess: string | undefined;

  const loadCache = async (force = false): Promise<LoginIssuerRecord | undefined> => {
    const t = now();
    if (!force && t - lastReadAt < KEYCHAIN_RECHECK_MS) return cached;
    const store = requireKeychain(opts.keychain);
    const current = await readCurrentLogin(store, keyHash);
    cached = current?.issuerRecord;
    lastReadAt = now();
    return cached;
  };

  const runRenew = async (beforeAccess: string | undefined): Promise<void> => {
    const store = requireKeychain(opts.keychain);
    const current = await readCurrentLogin(store, keyHash);
    if (!current) {
      cached = undefined;
      lastReadAt = now();
      throw new McpNeedsLogin(opts.identity.server);
    }
    const { issuerRecord } = current;
    if (!issuerRecord.tokens?.refresh_token || !issuerRecord.client) {
      throw new McpNeedsLogin(opts.identity.server);
    }
    if (
      beforeAccess !== undefined &&
      issuerRecord.tokens.access_token !== beforeAccess &&
      (issuerRecord.expiresAt === undefined || issuerRecord.expiresAt - now() > RENEW_BEFORE_MS)
    ) {
      cached = issuerRecord;
      lastReadAt = now();
      return;
    }

    let info: OAuthServerInfo;
    try {
      info = await discoverCheckedServerInfo(serverUrl, secretFetch);
    } catch (err) {
      if (err instanceof IssuerMismatchError) {
        throw new McpNeedsLogin(
          opts.identity.server,
          `Server "${opts.identity.server}" returned mismatched login metadata; run "koichi mcp login ${opts.identity.server}".`,
        );
      }
      if (err instanceof InsecureTokenEndpointError) {
        throw new Error(`The login server for "${opts.identity.server}" does not use HTTPS.`);
      }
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
    assertSafeLoginUrl(tokenEndpoint, "The login server's token endpoint");

    const metadata = info.authorizationServerMetadata;
    const resource = info.resourceMetadata?.resource ?? issuerRecord.resource;
    if (resource !== undefined) assertResourceMatchesServer(serverUrl, resource);

    let renewed: Awaited<ReturnType<typeof refreshAuthorization>>;
    try {
      renewed = await refreshAuthorization(info.authorizationServerUrl, {
        ...(metadata ? { metadata } : {}),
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
        await clearCurrentIssuer(store, keyHash, issuerRecord.issuer);
        cached = undefined;
        lastReturnedAccess = undefined;
        lastReadAt = now();
        throw new McpNeedsLogin(opts.identity.server);
      }
      if (err instanceof InsecureTokenEndpointError) {
        throw new Error(`The login server for "${opts.identity.server}" does not use HTTPS.`);
      }
      throw new Error(scrubErrorMessage(err, `Could not renew login for "${opts.identity.server}".`));
    }

    registerSecretFields(renewed);
    const stamped: StoredOAuthTokens = {
      ...renewed,
      refresh_token: renewed.refresh_token ?? issuerRecord.tokens.refresh_token,
      issuer: issuerRecord.issuer,
    };
    const revocationEndpoint = getRevocationEndpoint(metadata);
    const nextRecord: LoginIssuerRecord = {
      ...issuerRecord,
      tokens: stamped,
      expiresAt: expiresAtFromTokens(stamped, now()),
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
  };

  const renew = async (): Promise<void> => {
    const store = requireKeychain(opts.keychain);
    const flights = getFlightMap(store);
    const existing = flights.get(keyHash);
    if (existing) return existing;
    const beforeAccess = lastReturnedAccess ?? cached?.tokens?.access_token;
    const task = (async () => {
      if (opts.stateDir) {
        await withAsyncStateLock(
          opts.stateDir,
          `mcp-login-${keyHash.slice(0, 16)}.lock`,
          "another Koichi process is renewing this login; try again in a moment",
          () => runRenew(beforeAccess),
        );
      } else {
        await runRenew(beforeAccess);
      }
    })();
    flights.set(keyHash, task);
    try {
      await task;
    } finally {
      if (flights.get(keyHash) === task) flights.delete(keyHash);
    }
  };

  const access = async (): Promise<string | undefined> => {
    const record = await loadCache();
    if (!record?.tokens?.access_token) return undefined;
    if (record.expiresAt !== undefined && record.expiresAt - now() <= RENEW_BEFORE_MS) {
      await renew();
      const updated = cached?.tokens?.access_token;
      if (updated) lastReturnedAccess = updated;
      return updated;
    }
    lastReturnedAccess = record.tokens.access_token;
    return record.tokens.access_token;
  };

  const clientMetadata: OAuthClientMetadata = {
    client_name: "Koichi",
    redirect_uris: [],
    grant_types: ["refresh_token"],
    token_endpoint_auth_method: "none",
    application_type: "native",
  };

  const provider: OAuthClientProvider = {
    sdkLogger: SILENT_LOGGER,
    get redirectUrl() {
      return undefined;
    },
    get clientMetadata() {
      return clientMetadata;
    },
    async clientInformation(ctx?: OAuthClientInformationContext) {
      const record = await loadCache();
      if (!record?.client) return undefined;
      if (ctx && ctx.issuer !== record.issuer) return undefined;
      return record.client;
    },
    saveClientInformation() {
      throw new McpNeedsLogin(opts.identity.server);
    },
    async tokens(ctx?: OAuthClientInformationContext) {
      const record = await loadCache();
      if (!record?.tokens) return undefined;
      if (ctx && ctx.issuer !== record.issuer) return undefined;
      return record.tokens;
    },
    async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext) {
      registerSecretFields(tokens);
      const store = requireKeychain(opts.keychain);
      const record = await loadCache(true);
      if (!record || (ctx && ctx.issuer !== record.issuer)) {
        throw new McpNeedsLogin(opts.identity.server);
      }
      const next: LoginIssuerRecord = {
        ...record,
        tokens: { ...tokens, issuer: record.issuer },
        expiresAt: expiresAtFromTokens(tokens, now()),
      };
      await saveIssuerRecord(store, keyHash, next);
      cached = next;
      lastReadAt = now();
    },
    redirectToAuthorization() {
      throw new McpNeedsLogin(opts.identity.server);
    },
    saveCodeVerifier() {
      throw new McpNeedsLogin(opts.identity.server);
    },
    codeVerifier() {
      throw new McpNeedsLogin(opts.identity.server);
    },
    async validateResourceURL(url, resource) {
      if (resource === undefined) return undefined;
      return assertResourceMatchesServer(new URL(String(url)), resource);
    },
  };

  return { access, renew, provider };
}
