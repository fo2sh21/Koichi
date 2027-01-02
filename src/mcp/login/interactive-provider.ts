import {
  AuthorizationServerMismatchError,
  type OAuthClientInformationContext,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { KeychainStore } from "../link.ts";
import { loginIdentityKey, type LoginIdentity, type LoginIssuerRecord } from "./identity.ts";
import { listLoginKey, unlistLoginKey } from "./server-index.ts";
import {
  SILENT_LOGGER,
  assertMetadataEndpoints,
  expiresAtFromTokens,
  expiresInMsFromTokens,
  getRevocationEndpoint,
  saveIssuerRecord,
  withLoginLock,
} from "./provider-shared.ts";
import {
  assertResourceMatchesServer,
  assertSafeLoginUrl,
  assertUsableLoginValues,
  isLoopbackHostname,
  originOfLoginUrl,
  registerSecretFields,
} from "./urls.ts";

export interface InteractiveProviderOptions {
  identity: LoginIdentity;
  keychain: KeychainStore;
  stateDir: string;
  redirectUrl: string;
  state: string;
  now?: () => number;
  signal?: AbortSignal;
}

export interface InteractiveLoginProvider extends OAuthClientProvider {
  readonly capturedAuthorizationUrl: URL | undefined;
  readonly savedDiscoveryState: OAuthDiscoveryState | undefined;
  readonly loginOrigins: readonly string[];
  readonly keyHash: string;
  freezeDiscovery(): void;
}

export function createInteractiveProvider(opts: InteractiveProviderOptions): InteractiveLoginProvider {
  const serverUrl = assertSafeLoginUrl(opts.identity.address, "The server address", true);
  const allowLoopback = isLoopbackHostname(serverUrl.hostname);
  const keyHash = loginIdentityKey(opts.identity);
  const now = opts.now ?? Date.now;
  let verifier: string | undefined;
  let discovery: OAuthDiscoveryState | undefined;
  let discoveryFrozen = false;
  let originsFrozen = false;
  const loginOrigins: string[] = [];
  let resourceUrl: string | undefined;
  let capturedAuthUrl: URL | undefined;
  const clientsByIssuer = new Map<string, StoredOAuthClientInformation>();

  const addOrigin = (value: string | URL | undefined): void => {
    if (originsFrozen || value === undefined) return;
    const origin = originOfLoginUrl(value);
    if (origin && !loginOrigins.includes(origin)) loginOrigins.push(origin);
  };

  const clientMetadata: OAuthClientMetadata = {
    client_name: "Koichi",
    redirect_uris: [opts.redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "native",
  };

  return {
    sdkLogger: SILENT_LOGGER,
    keyHash,
    freezeDiscovery() {
      discoveryFrozen = true;
      originsFrozen = true;
    },
    get capturedAuthorizationUrl() {
      return capturedAuthUrl;
    },
    get savedDiscoveryState() {
      return discovery;
    },
    get loginOrigins() {
      return [...loginOrigins];
    },
    get redirectUrl() {
      return opts.redirectUrl;
    },
    get clientMetadata() {
      return clientMetadata;
    },
    state() {
      registerSecretFields(opts.state);
      return opts.state;
    },
    // Always register a fresh client for this login's redirect port and path.
    clientInformation(ctx?: OAuthClientInformationContext) {
      if (!ctx) return undefined;
      return clientsByIssuer.get(ctx.issuer);
    },
    saveClientInformation(info: StoredOAuthClientInformation, ctx?: OAuthClientInformationContext) {
      registerSecretFields(info);
      const issuer = ctx?.issuer ?? info.issuer;
      if (issuer) clientsByIssuer.set(issuer, { ...info, issuer });
    },
    tokens() {
      return undefined;
    },
    async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext) {
      registerSecretFields(tokens);
      assertUsableLoginValues(tokens);
      const issuer =
        ctx?.issuer ??
        tokens.issuer ??
        discovery?.authorizationServerMetadata?.issuer ??
        discovery?.authorizationServerUrl;
      if (!issuer) throw new Error("The login server did not confirm its identity.");
      assertSafeLoginUrl(issuer, "The login server address", allowLoopback);
      const expectedIssuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
      if (expectedIssuer && issuer !== expectedIssuer) {
        throw new AuthorizationServerMismatchError(expectedIssuer, issuer);
      }
      const client = clientsByIssuer.get(issuer);
      const meta = discovery?.authorizationServerMetadata;
      const revocationEndpoint = getRevocationEndpoint(meta);
      const expiresAt = expiresAtFromTokens(tokens, now());
      const expiresInMs = expiresAt === undefined ? undefined : expiresInMsFromTokens(tokens);
      const record: LoginIssuerRecord = {
        v: 1,
        issuer,
        ...(client ? { client } : {}),
        tokens: { ...tokens, issuer },
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(expiresInMs !== undefined ? { expiresInMs } : {}),
        ...(resourceUrl ? { resource: resourceUrl } : {}),
        origins: [...loginOrigins],
        ...(meta?.token_endpoint ? { tokenEndpoint: meta.token_endpoint } : {}),
        ...(revocationEndpoint ? { revocationEndpoint } : {}),
        ...(meta?.token_endpoint_auth_methods_supported
          ? { tokenEndpointAuthMethodsSupported: meta.token_endpoint_auth_methods_supported }
          : {}),
        ...(meta?.authorization_response_iss_parameter_supported !== undefined
          ? { authorizationResponseIssParameterSupported: meta.authorization_response_iss_parameter_supported }
          : {}),
      };
      await withLoginLock(opts.stateDir, keyHash, async () => {
        if (opts.signal?.aborted) throw new Error("Login was cancelled.");
        // Listed first: a login that is saved but not listed would be missed by logout.
        const added = await listLoginKey(opts.keychain, opts.identity, keyHash, opts.stateDir);
        if (opts.signal?.aborted) {
          if (added) await unlistLoginKey(opts.keychain, opts.identity, keyHash, opts.stateDir).catch(() => {});
          throw new Error("Login was cancelled.");
        }
        await saveIssuerRecord(opts.keychain, keyHash, record);
      });
    },
    redirectToAuthorization(authorizationUrl: URL) {
      const safe = assertSafeLoginUrl(authorizationUrl, "The login page address", allowLoopback);
      if (safe.searchParams.get("code_challenge_method") !== "S256" || !safe.searchParams.get("code_challenge")) {
        throw new Error("The login server did not enable PKCE S256.");
      }
      capturedAuthUrl = safe;
      addOrigin(safe);
    },
    saveCodeVerifier(codeVerifier: string) {
      registerSecretFields(codeVerifier);
      verifier = codeVerifier;
    },
    codeVerifier() {
      if (!verifier) throw new Error("Login verifier is missing.");
      return verifier;
    },
    saveResourceUrl(url: string) {
      resourceUrl = url;
    },
    resourceUrl() {
      return resourceUrl;
    },
    saveDiscoveryState(state: OAuthDiscoveryState) {
      assertSafeLoginUrl(state.authorizationServerUrl, "The login server address", allowLoopback);
      assertMetadataEndpoints(state.authorizationServerMetadata, allowLoopback, true, state.authorizationServerUrl);
      if (discoveryFrozen || discovery !== undefined) {
        const expected =
          discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl ?? "unknown";
        const actual = state.authorizationServerMetadata?.issuer ?? state.authorizationServerUrl;
        throw new AuthorizationServerMismatchError(expected, actual);
      }
      discovery = state;
      const meta = state.authorizationServerMetadata;
      addOrigin(meta?.issuer ?? state.authorizationServerUrl);
      addOrigin(meta?.token_endpoint ?? new URL("/token", state.authorizationServerUrl).href);
      addOrigin(meta?.registration_endpoint);
      addOrigin(meta?.authorization_endpoint);
      addOrigin(getRevocationEndpoint(meta));
    },
    discoveryState() {
      return discovery;
    },
    async validateResourceURL(url, resource) {
      if (resource === undefined) return undefined;
      return assertResourceMatchesServer(new URL(String(url)), resource);
    },
  };
}
