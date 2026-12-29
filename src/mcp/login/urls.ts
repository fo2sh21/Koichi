import { registerLoadedSecret, scrubSecretValuesOnlyWithFlag } from "../../core/scrub.ts";

export const MAX_LOGIN_URL_BYTES = 8 * 1024;
const MAX_ERROR_CHARS = 240;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

export function assertSafeLoginUrl(raw: string | URL, what: string): URL {
  let url: URL;
  try {
    url = raw instanceof URL ? new URL(raw.href) : new URL(raw);
  } catch {
    throw new Error(`${what} is not a valid address`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
    throw new Error(`${what} must use https, or http on a local loopback address`);
  }
  if (url.username || url.password) {
    throw new Error(`${what} must not contain a user name or password`);
  }
  if (Buffer.byteLength(url.href, "utf8") > MAX_LOGIN_URL_BYTES) {
    throw new Error(`${what} is too long`);
  }
  return url;
}

export function assertResourceMatchesServer(serverUrl: URL, resource: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(resource);
  } catch {
    throw new Error("The server's login details name an invalid server address.");
  }
  if (parsed.origin !== serverUrl.origin) {
    throw new Error("The server's login details do not match this server's address.");
  }
  const requestedPath = serverUrl.pathname.endsWith("/") ? serverUrl.pathname : `${serverUrl.pathname}/`;
  const configuredPath = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
  if (requestedPath.length < configuredPath.length || !requestedPath.startsWith(configuredPath)) {
    throw new Error("The server's login details do not match this server's address.");
  }
  return parsed;
}

export function registerSecretFields(value: unknown): void {
  if (typeof value === "string") {
    registerLoadedSecret(value);
    return;
  }
  if (!value || typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  for (const key of ["access_token", "refresh_token", "id_token", "client_secret", "client_id", "code", "code_verifier"]) {
    const field = obj[key];
    if (typeof field === "string" && field.length > 0) registerLoadedSecret(field);
  }
}

export function cleanMessageText(raw: string, maxChars = MAX_ERROR_CHARS): string {
  const scrubbed = scrubSecretValuesOnlyWithFlag(raw).out;
  const flat = scrubbed.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

export function scrubErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : fallback;
  const cleaned = cleanMessageText(raw);
  return cleaned.length > 0 ? cleaned : fallback;
}
