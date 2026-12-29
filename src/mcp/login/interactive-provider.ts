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
import { readEntry } from "./entries.ts";
import {
  issuerEntryName,
  issuerKeyHash,
  loginIdentityKey,
  type LoginIdentity,
  type LoginIssuerRecord,
} from "./identity.ts";
import {
  SILENT_LOGGER,
  assertMetadataEndpoints,
  expiresAtFromTokens,
  getRevocationEndpoint,
  saveIssuerRecord,
} from "./provider-shared.ts";
import { assertResourceMatchesServer, assertSafeLoginUrl, registerSecretFields } from "./urls.ts";

export interface InteractiveProviderOptions {
  identity: LoginIdentity;
  keychain: KeychainStore;
  redirectUrl: string;
  state: string;
  now?: () => number;
}

export interface InteractiveLoginProvider extends OAuthClientProvider {
  readonly capturedAuthorizationUrl: URL | undefined;
  readonly savedDiscoveryState: OAuthDiscoveryState | undefined;
  readonly keyHash: string;
}

export function createInteractiveProvider(opts: InteractiveProviderOptions): InteractiveLoginProvider {
  const keyHash = loginIdentityKey(opts.identity);
  const now = opts.now ?? Date.now;
  let verifier: string | undefined;
  let discovery: OAuthDiscoveryState | undefined;
  let resourceUrl: string | undefined;
  let capturedAuthUrl: URL | undefined;
  const clientsByIssuer = new Map<string, StoredOAuthClientInformation>();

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
    get capturedAuthorizationUrl() {
      return capturedAuthUrl;
    },
    get savedDiscoveryState() {
      return discovery;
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
    async clientInformation(ctx?: OAuthClientInformationContext) {
      if (ctx) {
        const mem = clientsByIssuer.get(ctx.issuer);
        if (mem) return mem;
        const stored = await readEntry<LoginIssuerRecord>(
          opts.keychain,
          issuerEntryName(keyHash, issuerKeyHash(ctx.issuer)),
        );
        if (stored?.v === 1 && stored.issuer === ctx.issuer && stored.client) {
          registerSecretFields(stored.client);
          return stored.client;
        }
      }
      return undefined;
    },
    saveClientInformation(info: StoredOAuthClientInformation, ctx?: OAuthClientInformationContext) {
      registerSecretFields(info);
      const issuer = ctx?.issuer ?? info.issuer;
      if (issuer) clientsByIssuer.set(issuer, { ...info, issuer });
    },
    async tokens(ctx?: OAuthClientInformationContext) {
      if (!ctx) return undefined;
      const stored = await readEntry<LoginIssuerRecord>(
        opts.keychain,
        issuerEntryName(keyHash, issuerKeyHash(ctx.issuer)),
      );
      if (stored?.v === 1 && stored.issuer === ctx.issuer && stored.tokens) {
        registerSecretFields(stored.tokens);
        return stored.tokens;
      }
      return undefined;
    },
    async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext) {
      registerSecretFields(tokens);
      const issuer =
        ctx?.issuer ??
        tokens.issuer ??
        discovery?.authorizationServerMetadata?.issuer ??
        discovery?.authorizationServerUrl;
      if (!issuer) throw new Error("The login server did not confirm its identity.");
      const expectedIssuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
      if (expectedIssuer && issuer !== expectedIssuer) {
        throw new AuthorizationServerMismatchError(expectedIssuer, issuer);
      }
      const client = clientsByIssuer.get(issuer);
      const meta = discovery?.authorizationServerMetadata;
      const revocationEndpoint = getRevocationEndpoint(meta);
      const record: LoginIssuerRecord = {
        v: 1,
        issuer,
        ...(client ? { client } : {}),
        tokens: { ...tokens, issuer },
        expiresAt: expiresAtFromTokens(tokens, now()),
        ...(resourceUrl ? { resource: resourceUrl } : {}),
        ...(meta?.token_endpoint ? { tokenEndpoint: meta.token_endpoint } : {}),
        ...(revocationEndpoint ? { revocationEndpoint } : {}),
        ...(meta?.token_endpoint_auth_methods_supported
          ? { tokenEndpointAuthMethodsSupported: meta.token_endpoint_auth_methods_supported }
          : {}),
        ...(meta?.authorization_response_iss_parameter_supported !== undefined
          ? { authorizationResponseIssParameterSupported: meta.authorization_response_iss_parameter_supported }
          : {}),
      };
      await saveIssuerRecord(opts.keychain, keyHash, record);
    },
    redirectToAuthorization(authorizationUrl: URL) {
      const safe = assertSafeLoginUrl(authorizationUrl, "The login page address");
      if (safe.searchParams.get("code_challenge_method") !== "S256" || !safe.searchParams.get("code_challenge")) {
        throw new Error("The login server did not enable PKCE S256.");
      }
      capturedAuthUrl = safe;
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
      assertSafeLoginUrl(state.authorizationServerUrl, "The login server address");
      assertMetadataEndpoints(state.authorizationServerMetadata, true);
      discovery = state;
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
