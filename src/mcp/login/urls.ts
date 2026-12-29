import type { StoredOAuthTokens } from "@modelcontextprotocol/client";
import { registerLoadedSecret, scrubStringWithFlag } from "../../core/scrub.ts";
import { sanitizeText } from "../../core/text-sanitize.ts";

export const MAX_LOGIN_URL_BYTES = 8 * 1024;
export const MIN_LOGIN_VALUE_LENGTH = 16;
const MAX_ERROR_CHARS = 240;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const UNUSABLE_VALUE_CHARS = /[\s\u0000-\u001f\u007f-\u009f]/;
const UNUSABLE_VALUE_MESSAGE = "the login server sent an unusable token";

export function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

export function assertSafeLoginUrl(raw: string | URL, what: string, allowLoopback = true): URL {
  let url: URL;
  try {
    url = raw instanceof URL ? new URL(raw.href) : new URL(raw);
  } catch {
    throw new Error(`${what} is not a valid address`);
  }
  const loopback = isLoopbackHostname(url.hostname);
  if (!allowLoopback && loopback) {
    throw new Error(`${what} cannot point to this computer`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowLoopback && loopback)) {
    throw new Error(
      allowLoopback ? `${what} must use https, or http on a local loopback address` : `${what} must use https`,
    );
  }
  if (url.username || url.password) {
    throw new Error(`${what} must not contain a user name or password`);
  }
  if (Buffer.byteLength(url.href, "utf8") > MAX_LOGIN_URL_BYTES) {
    throw new Error(`${what} is too long`);
  }
  return url;
}

export function assertSameOriginEndpoint(issuerUrl: URL, endpointUrl: URL): void {
  if (endpointUrl.origin !== issuerUrl.origin) {
    const issuerHost = cleanMessageText(issuerUrl.host);
    const otherHost = cleanMessageText(endpointUrl.host);
    throw new Error(`Login refused: the login service ${issuerHost} sends logins to another host (${otherHost}).`);
  }
}

export function assertResourceMatchesServer(serverUrl: URL, resource: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(resource);
  } catch {
    throw new Error("The server's login details name an invalid server address.");
  }
  if (parsed.username || parsed.password || parsed.hash || resource.includes("#")) {
    throw new Error("The server's login details contain an unsupported server address.");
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

function isUsableLoginValue(value: unknown): value is string {
  return typeof value === "string" && value.length >= MIN_LOGIN_VALUE_LENGTH && !UNUSABLE_VALUE_CHARS.test(value);
}

export function assertUsableLoginValues(tokens: StoredOAuthTokens): void {
  if (!isUsableLoginValue(tokens.access_token)) {
    throw new Error(UNUSABLE_VALUE_MESSAGE);
  }
  if (tokens.refresh_token !== undefined && !isUsableLoginValue(tokens.refresh_token)) {
    throw new Error(UNUSABLE_VALUE_MESSAGE);
  }
}

const SECRET_FIELD_NAMES = [
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "code",
  "code_verifier",
  "state",
] as const;

const SECRET_FIELD_SET = new Set<string>(SECRET_FIELD_NAMES);

export function registerSecretFields(value: unknown): void {
  if (typeof value === "string") {
    registerLoadedSecret(value);
    return;
  }
  if (!value || typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  for (const key of SECRET_FIELD_NAMES) {
    const field = obj[key];
    if (typeof field === "string" && field.length > 0) registerLoadedSecret(field);
  }
}

export function registerSecretFieldsFromText(text: string): void {
  if (text.length === 0) return;
  try {
    const parsed: unknown = JSON.parse(text);
    registerSecretFields(parsed);
  } catch {}
  if (text.includes("=")) {
    try {
      const params = new URLSearchParams(text);
      for (const [key, value] of params.entries()) {
        if (SECRET_FIELD_SET.has(key) && value.length > 0) registerLoadedSecret(value);
      }
    } catch {}
  }
}

export function cleanMessageText(raw: string, maxChars = MAX_ERROR_CHARS): string {
  const scrubbed = scrubStringWithFlag(raw).out;
  const flat = sanitizeText(scrubbed).replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

export function scrubErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : fallback;
  const cleaned = cleanMessageText(raw);
  return cleaned.length > 0 ? cleaned : fallback;
}
