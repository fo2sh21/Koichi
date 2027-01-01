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

function hasAtInAuthority(raw: string): boolean {
  const trimmed = raw.replace(/^[\u0000-\u0020]+/, "");
  const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(trimmed);
  return match !== null && match[1]!.includes("@");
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
  if (url.username || url.password || hasAtInAuthority(raw instanceof URL ? raw.href : raw)) {
    throw new Error(`${what} must not contain a user name or password`);
  }
  if (Buffer.byteLength(url.href, "utf8") > MAX_LOGIN_URL_BYTES) {
    throw new Error(`${what} is too long`);
  }
  return url;
}

const MAX_STORED_LOGIN_ORIGINS = 32;

export function originOfLoginUrl(value: string | URL | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return new URL(value instanceof URL ? value.href : value).origin;
  } catch {
    return undefined;
  }
}

function isExactOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LOGIN_URL_BYTES) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function storedLoginOrigins(issuer: string, origins: unknown): ReadonlySet<string> {
  const issuerOrigin = originOfLoginUrl(issuer);
  const fallback = new Set<string>(issuerOrigin ? [issuerOrigin] : []);
  if (!Array.isArray(origins) || origins.length === 0 || origins.length > MAX_STORED_LOGIN_ORIGINS) return fallback;
  const allowed = new Set<string>();
  for (const raw of origins) {
    if (!isExactOrigin(raw)) return fallback;
    allowed.add(raw);
  }
  if (!issuerOrigin || !allowed.has(issuerOrigin)) return fallback;
  return allowed;
}

export function hostsFromOrigins(origins: readonly string[]): string[] {
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const origin of origins) {
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      continue;
    }
    if (seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}

export function assertLoginOriginAllowed(url: URL, allowed: ReadonlySet<string>): void {
  if (allowed.has(url.origin)) return;
  const host = cleanMessageText(url.host);
  throw new Error(`Login refused: the login server tried to use the host ${host}, which was not shown before you agreed.`);
}

export function assertResourceMatchesServer(serverUrl: URL, resource: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(resource);
  } catch {
    throw new Error("The server's login details name an invalid server address.");
  }
  if (hasAtInAuthority(resource) || parsed.username || parsed.password || parsed.hash || resource.includes("#")) {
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
const MAX_SECRET_FIELD_DEPTH = 8;
const MAX_SECRET_FIELD_ENTRIES = 500;

function walkSecretFields(node: unknown, depth: number, budget: { left: number }): void {
  if (budget.left <= 0 || depth > MAX_SECRET_FIELD_DEPTH || !node || typeof node !== "object") return;
  budget.left -= 1;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (budget.left <= 0) return;
      budget.left -= 1;
      walkSecretFields(item, depth + 1, budget);
    }
    return;
  }
  const fields = node as Record<string, unknown>;
  for (const name of SECRET_FIELD_NAMES) {
    const own = Object.hasOwn(fields, name) ? fields[name] : undefined;
    if (typeof own === "string" && own.length > 0) registerLoadedSecret(own);
  }
  for (const child of Object.values(fields)) {
    if (budget.left <= 0) return;
    budget.left -= 1;
    walkSecretFields(child, depth + 1, budget);
  }
}

export function registerSecretFields(value: unknown): void {
  if (typeof value === "string") {
    registerLoadedSecret(value);
    return;
  }
  walkSecretFields(value, 0, { left: MAX_SECRET_FIELD_ENTRIES });
}

export function registerSecretFieldsFromText(text: string): void {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (trimmed.length === 0) return;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    registerSecretFields(parsed);
  } catch {}
  if (trimmed.includes("=")) {
    try {
      const params = new URLSearchParams(trimmed);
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
