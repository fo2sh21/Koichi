import {
  AuthorizationServerMismatchError,
  InsecureTokenEndpointError,
  IssuerMismatchError,
  RegistrationRejectedError,
  auth,
  validateAuthorizationResponseIssuer,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import type { CheckedFetch, KeychainStore } from "../link.ts";
import { openInBrowser } from "./browser.ts";
import { formatCallbackError, generateLoginState, startCallbackServer } from "./callback.ts";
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
import { formatSdkLoginError, markLoggedOut } from "./provider-shared.ts";
import { readListedLoginKeys, writeListedLoginKeys } from "./server-index.ts";
import {
  createInteractiveProvider,
  readCurrentLogin,
  withLoginLock,
  wrapSecretFetch,
} from "./provider.ts";
import {
  assertLoginOriginAllowed,
  assertSafeLoginUrl,
  cleanMessageText,
  hostsFromOrigins,
  isLoopbackHostname,
  registerSecretFields,
  scrubErrorMessage,
  storedLoginOrigins,
} from "./urls.ts";

const REVOKE_TIMEOUT_MS = 5_000;

export type LoginState = "none" | "in" | "expired";

export interface LoginToServerOptions {
  identity: LoginIdentity;
  address?: string;
  fetch: CheckedFetch;
  keychain: KeychainStore | null;
  stateDir: string;
  confirm: (host: string, address: string, hosts: readonly string[]) => Promise<boolean>;
  open?: (url: URL) => Promise<void>;
  say?: (message: string) => void;
  signal?: AbortSignal;
  now?: () => number;
  callbackTimeoutMs?: number;
}

export interface LogoutOfServerOptions {
  identity: LoginIdentity;
  fetch: CheckedFetch;
  keychain: KeychainStore | null;
  stateDir: string;
}

export interface LoginStateOptions {
  identity: LoginIdentity;
  keychain: KeychainStore | null;
  now?: () => number;
}

function registrationDeniedMessage(
  err: unknown,
  discovery: OAuthDiscoveryState | undefined,
  server: string,
): string | undefined {
  if (!(err instanceof RegistrationRejectedError) || (err.status !== 401 && err.status !== 403)) return undefined;
  const meta = discovery?.authorizationServerMetadata;
  const raw = meta?.registration_endpoint ?? meta?.issuer ?? discovery?.authorizationServerUrl;
  if (typeof raw !== "string") return undefined;
  let host: string;
  try {
    host = cleanMessageText(new URL(raw).host);
  } catch {
    return undefined;
  }
  if (host.length === 0) return undefined;
  return `The login service ${host} does not let new apps sign in, so Koichi cannot log in to "${server}".`;
}

function toPlainLoginError(err: unknown, server: string, discovery?: OAuthDiscoveryState): Error {
  const registrationMessage = registrationDeniedMessage(err, discovery, server);
  if (registrationMessage) return new Error(registrationMessage);
  if (err instanceof IssuerMismatchError) {
    return new Error(`Server "${server}" did not confirm its login issuer.`);
  }
  if (err instanceof AuthorizationServerMismatchError) {
    return new Error(`Server "${server}" changed its login issuer during login.`);
  }
  if (err instanceof InsecureTokenEndpointError) {
    return new Error(`The login server for "${server}" does not use HTTPS.`);
  }
  const sdkMessage = formatSdkLoginError(err);
  if (sdkMessage) return new Error(sdkMessage);
  return new Error(scrubErrorMessage(err, `Could not log in to "${server}".`));
}

export async function loginToServer(opts: LoginToServerOptions): Promise<void> {
  const keychain = requireKeychain(opts.keychain);
  const throwIfCancelled = (): void => {
    if (opts.signal?.aborted) throw new Error("Login was cancelled.");
  };
  throwIfCancelled();
  const address = opts.address ?? opts.identity.address;
  const identity: LoginIdentity = { ...opts.identity, address };
  const serverUrl = assertSafeLoginUrl(address, "The server address", true);
  const allowLoopback = isLoopbackHostname(serverUrl.hostname);
  const secretFetch = wrapSecretFetch(opts.fetch, { allowLoopback, ...(opts.signal ? { signal: opts.signal } : {}) });
  const openFn = opts.open ?? ((url: URL) => openInBrowser(url, { projectRoot: opts.identity.projectRoot }));

  const state = generateLoginState();
  const callback = await startCallbackServer({
    expectedState: state,
    signal: opts.signal,
    ...(opts.callbackTimeoutMs !== undefined ? { timeoutMs: opts.callbackTimeoutMs } : {}),
  });

  try {
    throwIfCancelled();
    const provider = createInteractiveProvider({
      identity,
      keychain,
      stateDir: opts.stateDir,
      redirectUrl: callback.redirectUrl,
      state,
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    throwIfCancelled();
    const first = await auth(provider, {
      serverUrl,
      fetchFn: secretFetch,
      forceReauthorization: true,
    }).catch((err) => {
      if (opts.signal?.aborted) throw new Error("Login was cancelled.");
      throw toPlainLoginError(err, identity.server, provider.savedDiscoveryState);
    });

    throwIfCancelled();
    if (first === "AUTHORIZED") return;
    provider.freezeDiscovery();
    const authUrl = provider.capturedAuthorizationUrl;
    if (!authUrl) {
      throw new Error(`Server "${identity.server}" did not provide a login page address.`);
    }

    const safeAuthUrl = assertSafeLoginUrl(authUrl, "The login page address", allowLoopback);
    throwIfCancelled();
    // URL.host produces punycode (xn--) ASCII form and includes non-default ports.
    const host = safeAuthUrl.host;
    const origins = provider.loginOrigins;
    const allowedOrigins = new Set(origins);
    const hosts = hostsFromOrigins(origins);
    const confirmPromise = Promise.resolve().then(() => opts.confirm(host, safeAuthUrl.href, hosts));
    confirmPromise.catch(() => {});
    let confirmFinished = false;
    const earlyFailure = callback.wait().then(
      (res) => {
        if (confirmFinished) return false;
        throw new Error(
          res.error ? formatCallbackError(res.error, res.errorDescription) : "Login listener closed before confirmation.",
        );
      },
      (err) => {
        if (confirmFinished) return false;
        throw err;
      },
    );
    const approved = await Promise.race([confirmPromise, earlyFailure]);
    confirmFinished = true;
    if (!approved) throw new Error("Login was cancelled.");
    throwIfCancelled();

    try {
      await openFn(safeAuthUrl);
    } catch {
      if (opts.signal?.aborted) throw new Error("Login was cancelled.");
      opts.say?.(`Open this address in your browser to log in:\n${safeAuthUrl.href}`);
    }
    throwIfCancelled();

    const result = await callback.wait();
    throwIfCancelled();

    const meta = provider.savedDiscoveryState?.authorizationServerMetadata;
    const expectedIssuer = meta?.issuer ?? provider.savedDiscoveryState?.authorizationServerUrl;
    try {
      validateAuthorizationResponseIssuer({
        iss: result.iss,
        expectedIssuer,
        issParameterSupported: meta?.authorization_response_iss_parameter_supported === true,
      });
    } catch (err) {
      throw toPlainLoginError(err, identity.server);
    }

    if (result.error) {
      throw new Error(formatCallbackError(result.error, result.errorDescription));
    }
    if (!result.code) {
      throw new Error("The login page did not send back a login code.");
    }
    registerSecretFields(result.code);

    const savedDiscovery = provider.savedDiscoveryState;
    if (savedDiscovery) {
      assertSafeLoginUrl(expectedIssuer ?? savedDiscovery.authorizationServerUrl, "The login server address", allowLoopback);
      const tokenEndpoint = meta?.token_endpoint ?? new URL("/token", savedDiscovery.authorizationServerUrl).href;
      const tokenEndpointUrl = assertSafeLoginUrl(tokenEndpoint, "The login server's token endpoint", allowLoopback);
      assertLoginOriginAllowed(tokenEndpointUrl, allowedOrigins);
    }

    const noRediscoveryFetch: CheckedFetch = async (url, init) => {
      let parsed: URL | undefined;
      try {
        parsed = new URL(String(url));
      } catch {}
      if (parsed) assertLoginOriginAllowed(parsed, allowedOrigins);
      const method = (init?.method ?? "GET").toUpperCase();
      if (parsed && method === "GET") {
        const path = parsed.pathname;
        if (
          path.includes("/.well-known/oauth-authorization-server") ||
          path.includes("/.well-known/openid-configuration") ||
          path.includes("/.well-known/oauth-protected-resource")
        ) {
          return new Response(null, { status: 404 });
        }
      }
      return secretFetch(url, init);
    };

    throwIfCancelled();
    await auth(provider, {
      serverUrl,
      authorizationCode: result.code,
      ...(result.iss !== undefined ? { iss: result.iss } : {}),
      fetchFn: noRediscoveryFetch,
    }).catch((err) => {
      if (opts.signal?.aborted) throw new Error("Login was cancelled.");
      throw toPlainLoginError(err, identity.server);
    });
  } finally {
    await callback.close().catch(() => {});
  }
}

async function revokeBestEffort(
  fetchFn: CheckedFetch,
  record: LoginIssuerRecord,
  allowLoopback: boolean,
  attempted: Set<string>,
): Promise<void> {
  if (!record.revocationEndpoint) return;
  let endpoint: URL;
  try {
    assertSafeLoginUrl(record.issuer, "The login server address", allowLoopback);
    endpoint = assertSafeLoginUrl(record.revocationEndpoint, "The logout endpoint", allowLoopback);
  } catch {
    return;
  }
  if (!storedLoginOrigins(record.issuer, record.origins).has(endpoint.origin)) return;
  const clientId = record.client?.client_id;
  const targets: Array<{ token: string; hint: string }> = [];
  if (record.tokens?.refresh_token && !attempted.has(record.tokens.refresh_token)) {
    targets.push({ token: record.tokens.refresh_token, hint: "refresh_token" });
  }
  if (record.tokens?.access_token && !attempted.has(record.tokens.access_token)) {
    targets.push({ token: record.tokens.access_token, hint: "access_token" });
  }
  if (targets.length === 0) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REVOKE_TIMEOUT_MS);
  timer.unref?.();
  try {
    for (const target of targets) {
      attempted.add(target.token);
      const body = new URLSearchParams({ token: target.token, token_type_hint: target.hint });
      if (clientId) body.set("client_id", clientId);
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: controller.signal,
      }).catch(() => undefined);
      if (response?.body) await response.body.cancel().catch(() => {});
    }
  } finally {
    clearTimeout(timer);
  }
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
  const listed = await readListedLoginKeys(keychain, opts.identity);
  const keyHashes = new Set<string>(listed);
  keyHashes.add(currentKeyHash);

  const revokedTokens = new Set<string>();
  const snapshots = new Map<string, LoginIssuerRecord>();
  for (const keyHash of keyHashes) {
    const snapshot = await readCurrentLogin(keychain, keyHash);
    if (!snapshot) continue;
    snapshots.set(keyHash, snapshot.issuerRecord);
    await revokeBestEffort(
      opts.fetch,
      snapshot.issuerRecord,
      loopbackAllowedFor(snapshot.issuerRecord, fallbackLoopback),
      revokedTokens,
    );
  }

  const errors: Error[] = [];
  const removedKeys = new Set<string>();
  let removed = 0;
  for (const keyHash of keyHashes) {
    const keyErrors: Error[] = [];
    let hadLogin = false;
    try {
      await withLoginLock(opts.stateDir, keyHash, async () => {
        try {
          const keyRecord = await readEntry<LoginKeyRecord>(keychain, keyEntryName(keyHash));
          const issuerHashes = new Set<string>();
          if (keyRecord?.v === 1) {
            hadLogin = true;
            for (const hash of keyRecord.issuers) {
              if (typeof hash === "string" && hash.length > 0) issuerHashes.add(hash);
            }
            if (keyRecord.lastIssuer) issuerHashes.add(issuerKeyHash(keyRecord.lastIssuer));
          }
          const snapshot = snapshots.get(keyHash);
          if (snapshot) {
            hadLogin = true;
            issuerHashes.add(issuerKeyHash(snapshot.issuer));
          }
          const current = await readCurrentLogin(keychain, keyHash);
          if (current) {
            hadLogin = true;
            issuerHashes.add(issuerKeyHash(current.issuerRecord.issuer));
            await revokeBestEffort(
              opts.fetch,
              current.issuerRecord,
              loopbackAllowedFor(current.issuerRecord, fallbackLoopback),
              revokedTokens,
            );
          }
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
        } finally {
          markLoggedOut(keyHash);
        }
      });
    } catch (err) {
      keyErrors.push(toError(err));
    }
    if (keyErrors.length === 0) {
      removedKeys.add(keyHash);
      if (hadLogin) removed += 1;
    } else {
      errors.push(...keyErrors);
    }
  }

  if (listed.length > 0) {
    const remaining = listed.filter((key) => !removedKeys.has(key));
    if (remaining.length !== listed.length) {
      try {
        await writeListedLoginKeys(keychain, opts.identity, remaining);
      } catch (err) {
        errors.push(toError(err));
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new Error("Could not remove every saved login for this server.");
  return removed;
}

export async function loginState(opts: LoginStateOptions): Promise<LoginState> {
  const keychain = requireKeychain(opts.keychain);
  const keyHash = loginIdentityKey(opts.identity);
  const current = await readCurrentLogin(keychain, keyHash, opts.identity);
  if (!current?.issuerRecord.tokens?.access_token) return "none";
  const expiresAt = current.issuerRecord.expiresAt;
  if (expiresAt !== undefined && expiresAt <= (opts.now ?? Date.now)()) return "expired";
  return "in";
}
