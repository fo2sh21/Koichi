import {
  InsufficientScopeError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
  type JSONRPCMessage,
} from "@modelcontextprotocol/client";
import { registerLoadedSecret } from "../core/scrub.ts";
import { headerSecretParts, urlSecretValues } from "../outside/masked-values.ts";
import { fillReferences, OutsideItemError, referencedVariables, type OutsideItem } from "../outside/item.ts";
import type { CallLimits } from "../outside/process.ts";
import { McpNeedsLogin, type McpLogin } from "./link.ts";
import { cleanErrorText, isPlainObject } from "./listing.ts";
import { McpCallUnconfirmed, McpServerError } from "./types.ts";

export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const TRANSIENT_PROBE_STATUSES = new Set([408, 429]);

/** An HTTP request failure where the server is certain not to have run the call. */
export class McpNotSentError extends McpServerError {
  constructor(message: string) {
    super(message);
    this.name = "McpNotSentError";
  }
}

export interface PendingSend {
  message: JSONRPCMessage;
  isCall: boolean;
  written: boolean;
  isProbe: boolean;
  sawUnfollowedRedirect: boolean;
  responseKind?: "json" | "sse";
  notSentError?: Error;
  callEnded: boolean;
}

export function findNeedsLogin(err: unknown): McpNeedsLogin | undefined {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur instanceof Error; i++) {
    if (cur instanceof McpNeedsLogin) return cur;
    cur = cur.cause;
  }
  return undefined;
}

export function hasAuthorizationHeader(item: OutsideItem): boolean {
  return Object.keys(item.headers).some((name) => name.toLowerCase() === "authorization");
}

export function asRec(msg: JSONRPCMessage): Record<string, unknown> | null {
  return isPlainObject(msg) ? (msg as Record<string, unknown>) : null;
}

export function isCallRequest(msg: JSONRPCMessage): boolean {
  const rec = asRec(msg);
  return rec !== null && (rec["method"] === "tools/call" || rec["method"] === "resources/read") && rec["id"] !== undefined;
}

export function isAnyRequest(msg: JSONRPCMessage): msg is JSONRPCMessage & { id: string | number; method: string } {
  const rec = asRec(msg);
  return rec !== null && typeof rec["method"] === "string" && (typeof rec["id"] === "string" || typeof rec["id"] === "number");
}

export function isResponseFor(msg: JSONRPCMessage, id: string | number): boolean {
  const rec = asRec(msg);
  return rec !== null && rec["method"] === undefined && rec["id"] === id && ("result" in rec || "error" in rec);
}

export function mediaTypeOf(header: string | null): string {
  if (!header) return "";
  const semi = header.indexOf(";");
  return (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
}

export function buildHeaders(
  item: OutsideItem,
  env: Readonly<Record<string, string | undefined>>,
): { headers: Record<string, string>; hasAuthHeader: boolean; secretValues: string[] } {
  const headers: Record<string, string> = {};
  const secretValues: string[] = [];
  let hasAuthHeader = false;
  for (const [name, template] of Object.entries(item.headers)) {
    let value: string;
    try {
      value = fillReferences(template, env);
    } catch (err) {
      throw new McpNotSentError(err instanceof Error ? err.message : String(err));
    }
    headers[name] = value;
    registerLoadedSecret(value);
    if (value.length >= 4) secretValues.push(value);
    for (const part of headerSecretParts(value, name)) {
      registerLoadedSecret(part);
      if (part.length >= 4) secretValues.push(part);
    }
    for (const ref of referencedVariables(template)) {
      const refVal = Object.hasOwn(env, ref) ? env[ref] : undefined;
      if (refVal) {
        registerLoadedSecret(refVal);
        if (refVal.length >= 4) secretValues.push(refVal);
      }
    }
    if (name.toLowerCase() === "authorization") hasAuthHeader = true;
  }
  return { headers, hasAuthHeader, secretValues };
}

export function cleanHttpText(raw: string, url: URL, secrets: ReadonlySet<string>, maxChars: number): string {
  let out = raw;
  if (url.search.length > 1 || url.hash.length > 1) {
    out = out.split(url.href).join(`${url.origin}${url.pathname}`);
    if (url.search.length > 1) {
      out = out.split(url.search).join("");
      const noQ = url.search.slice(1);
      if (noQ.length >= 4) out = out.split(noQ).join("");
    }
    if (url.hash.length > 1) {
      out = out.split(url.hash).join("");
      const noH = url.hash.slice(1);
      if (noH.length >= 4) out = out.split(noH).join("");
    }
  }
  const fromUrl = new Set([...secrets, ...urlSecretValues(url.href)]);
  for (const secret of [...fromUrl].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) out = out.split(secret).join("[REDACTED]");
  }
  return cleanErrorText(out, maxChars);
}

/** Only errors explicitly marked notSent (or our own pre-connect classes) are certain not to have reached the server. */
export function isPreConnectRefusal(err: unknown): boolean {
  if (err instanceof OutsideItemError || err instanceof McpNotSentError) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    Object.hasOwn(err, "notSent") &&
    (err as Record<string, unknown>)["notSent"] === true
  );
}

export function makeAuthProvider(
  login: McpLogin,
  secrets: Set<string>,
  cleanText: (text: string) => string,
) {
  const wrapError = (err: unknown): Error =>
    err instanceof McpNeedsLogin ? err : new McpNotSentError(cleanText(err instanceof Error ? err.message : String(err)));
  return {
    token: async (): Promise<string | undefined> => {
      try {
        const value = await login.access();
        if (value) {
          registerLoadedSecret(value);
          if (value.length >= 4) secrets.add(value);
        }
        return value;
      } catch (err) {
        throw wrapError(err);
      }
    },
    onUnauthorized: async (): Promise<void> => {
      try {
        await login.renew();
      } catch (err) {
        throw wrapError(err);
      }
    },
  };
}

export interface CallWatcher {
  bytes(count: number): void;
  fail(error: Error): void;
}

const MAX_LIMIT_MS = 2_147_483_647;

function clampLimit(value: number): number {
  if (Number.isNaN(value)) return 0;
  if (value === Number.POSITIVE_INFINITY) return MAX_LIMIT_MS;
  return Math.max(0, Math.min(Math.floor(value), MAX_LIMIT_MS));
}

export function watchLinkCall<T>(
  answer: Promise<T>,
  limits: CallLimits,
  watchers: Set<CallWatcher>,
  onFatal: (reason: string) => void,
): Promise<T> {
  let fail!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const limitMs = clampLimit(limits.limitMs);
  const stallMs = clampLimit(limits.stallMs);
  const maxOutputBytes = clampLimit(limits.maxOutputBytes);
  const limitTimer = setTimeout(() => onFatal(`a call took longer than ${limitMs} ms`), limitMs);
  const newStall = () => setTimeout(() => onFatal(`a call was silent for ${stallMs} ms`), stallMs);
  let stallTimer = newStall();
  let bytes = 0;
  const watcher: CallWatcher = {
    bytes: (n) => {
      clearTimeout(stallTimer);
      stallTimer = newStall();
      bytes += n;
      if (bytes > maxOutputBytes) onFatal(`a call returned more than ${maxOutputBytes} bytes`);
    },
    fail,
  };
  watchers.add(watcher);
  return Promise.race([answer, failed]).finally(() => {
    clearTimeout(limitTimer);
    clearTimeout(stallTimer);
    watchers.delete(watcher);
  });
}

export function findSendStateForBody(
  method: string,
  init: RequestInit | undefined,
  pendingSends: ReadonlyMap<string | number, PendingSend>,
): PendingSend | null {
  if (method !== "POST" || typeof init?.body !== "string") return null;
  try {
    const parsed = JSON.parse(init.body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const id = (parsed as Record<string, unknown>)["id"];
    if (typeof id === "string" || typeof id === "number") return pendingSends.get(id) ?? null;
  } catch {}
  return null;
}

export function isSameOriginRedirect(input: string | URL, response: Response): boolean {
  const target = response.headers.get("location");
  if (!target || (response.status !== 307 && response.status !== 308)) return false;
  try {
    const from = new URL(typeof input === "string" ? input : input.href);
    const to = new URL(target, from);
    return to.origin === from.origin && !(to.username || to.password);
  } catch {
    return false;
  }
}

export function classifyHttpSendError(
  err: unknown,
  sendState: PendingSend,
  ctx: {
    serverName: string;
    hasAuthHeader: boolean;
    hasLogin: boolean;
    hasSession: boolean;
    onSessionExpired(): void;
    cleanText(text: string): string;
    cleanError(err: unknown): Error;
  },
): Error {
  const authError = (afterRenew: boolean): Error => {
    if (ctx.hasAuthHeader) {
      return new McpNotSentError(`Server "${ctx.serverName}" refused the configured credentials (HTTP 401).`);
    }
    if (!ctx.hasLogin) return new McpNeedsLogin(ctx.serverName);
    const msg = afterRenew
      ? `Server "${ctx.serverName}" still refused the login after renewing it (HTTP 401).`
      : `Server "${ctx.serverName}" refused the login (HTTP 401).`;
    return new McpNotSentError(msg);
  };
  const needsLogin = findNeedsLogin(err);
  if (needsLogin) return needsLogin;
  if (sendState.sawUnfollowedRedirect && sendState.isCall && sendState.written) {
    return new McpCallUnconfirmed(ctx.cleanText(err instanceof Error ? err.message : String(err)));
  }
  if (sendState.notSentError) return sendState.notSentError;
  if (err instanceof McpNotSentError) return err;
  if (err instanceof InsufficientScopeError) {
    return new McpNotSentError(`Server "${ctx.serverName}" denied access: the login does not have enough permission (HTTP 403).`);
  }
  if (err instanceof UnauthorizedError) return authError(false);
  if (err instanceof SdkHttpError) {
    const status = (err.data as { status?: number } | undefined)?.status;
    if (status === 401) return authError(true);
    if (status === 403) return new McpNotSentError(`Server "${ctx.serverName}" denied access (HTTP 403).`);
    if (sendState.sawUnfollowedRedirect || (typeof status === "number" && REDIRECT_STATUSES.has(status))) {
      return new McpNotSentError(ctx.cleanText(err.message));
    }
    if (status === 404 && ctx.hasSession) {
      ctx.onSessionExpired();
      return new Error("the server session expired (HTTP 404)");
    }
    return ctx.cleanError(err);
  }
  if (err instanceof SdkError && err.code === SdkErrorCode.ClientHttpAuthentication) {
    return authError(true);
  }
  if (sendState.sawUnfollowedRedirect) {
    return new McpNotSentError(ctx.cleanText(err instanceof Error ? err.message : String(err)));
  }
  return ctx.cleanError(err);
}
