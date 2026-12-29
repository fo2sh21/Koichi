import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type Socket } from "node:net";
import type { CheckedFetch } from "../mcp/link.ts";
import { buildBodyStream, createDecoders, makeAbortError } from "./response-body.ts";
import { isBlockedIp, isLoopbackIp, type LookupEntry } from "./ssrf.ts";

export interface CheckedFetchTimeouts {
  connectMs?: number;
}

export interface CheckedFetchOptions {
  allowLoopback: boolean;
  lookup?: (hostname: string) => Promise<readonly LookupEntry[]>;
  timeouts?: CheckedFetchTimeouts;
  /** Extra trusted CA certificates (PEM or DER), for tests. Never disables verification. */
  ca?: string | Buffer | ReadonlyArray<string | Buffer>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const MAX_HEADER_BYTES = 64 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const retryableConnectErrors = new WeakSet<Error>();

function notSent<T extends Error>(err: T): T & { notSent: true } {
  return Object.defineProperty(err, "notSent", {
    value: true,
    enumerable: true,
    configurable: true,
  }) as T & { notSent: true };
}

function unbracketIpv6(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isLocalhostName(rawHost: string): boolean {
  return rawHost === "localhost" || rawHost === "127.0.0.1" || rawHost === "::1";
}

function isHeaderOverflowError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { code?: unknown }).code === "HPE_HEADER_OVERFLOW";
}

async function defaultLookup(hostname: string): Promise<readonly LookupEntry[]> {
  const results = await dns.lookup(hostname, { all: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

function parseAndValidateUrl(input: string | URL, allowLoopback: boolean): { url: URL; host: string; rawHost: string } {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    throw notSent(new Error("Invalid URL."));
  }

  const host = url.hostname;
  if (url.protocol === "http:") {
    if (!allowLoopback || !isLocalhostName(unbracketIpv6(host))) {
      throw notSent(new Error(host ? `Plain HTTP is not allowed for ${host}.` : "Plain HTTP is not allowed."));
    }
  } else if (url.protocol !== "https:") {
    throw notSent(new Error(host ? `Only HTTPS connections are allowed for ${host}.` : "Only HTTPS connections are allowed."));
  }

  if (!host) {
    throw notSent(new Error("Invalid URL."));
  }
  if (url.username !== "" || url.password !== "") {
    throw notSent(new Error(`URLs with a username or password are not allowed for ${host}.`));
  }

  return { url, host, rawHost: unbracketIpv6(host) };
}

function encodeBody(body: BodyInit | null | undefined, method: string, host: string): { payload: Buffer | undefined; isFormParams: boolean } {
  if (body === undefined || body === null) {
    return { payload: undefined, isFormParams: false };
  }
  if (method === "GET" || method === "HEAD") {
    throw notSent(new TypeError(`Request with ${method} method cannot have a body for ${host}.`));
  }
  if (typeof body === "string") {
    return { payload: Buffer.from(body, "utf8"), isFormParams: false };
  }
  if (body instanceof URLSearchParams) {
    return { payload: Buffer.from(body.toString(), "utf8"), isFormParams: true };
  }
  if (body instanceof Uint8Array) {
    return { payload: Buffer.from(body.buffer, body.byteOffset, body.byteLength), isFormParams: false };
  }
  throw notSent(new TypeError(`Unsupported request body for ${host}.`));
}

function buildRequestHeaders(
  initHeaders: HeadersInit | undefined,
  url: URL,
  payload: Buffer | undefined,
  isFormParams: boolean,
): http.OutgoingHttpHeaders {
  const normalized = new Headers(initHeaders);
  const out: http.OutgoingHttpHeaders = {};
  normalized.forEach((value, key) => {
    out[key] = value;
  });
  if (isFormParams && !normalized.has("content-type")) {
    out["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";
  }
  if (payload !== undefined && !normalized.has("content-length") && !normalized.has("transfer-encoding")) {
    out["content-length"] = String(payload.byteLength);
  }
  out["accept-encoding"] = "identity";
  out["host"] = url.host;
  out["connection"] = "close";
  return out;
}

function measureRawHeaders(rawHeaders: readonly string[]): number {
  let bytes = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    bytes += Buffer.byteLength(rawHeaders[i]!) + Buffer.byteLength(rawHeaders[i + 1] ?? "") + 4;
  }
  return bytes;
}

function buildResponseHeaders(rawHeaders: readonly string[]): Headers {
  const headers = new Headers();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    headers.append(rawHeaders[i]!, rawHeaders[i + 1] ?? "");
  }
  return headers;
}

function resolveWithDeadline(
  rawHost: string,
  host: string,
  lookup: (hostname: string) => Promise<readonly LookupEntry[]>,
  signal: AbortSignal | undefined,
  deadlineMs: number,
): Promise<readonly LookupEntry[]> {
  const literalFamily = isIP(rawHost);
  if (literalFamily !== 0) {
    return Promise.resolve([{ address: rawHost, family: literalFamily === 6 ? 6 : 4 }]);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (err: Error | null, entries?: readonly LookupEntry[]) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(notSent(err));
      else resolve(entries!);
    };

    const onAbort = () => finish(makeAbortError());

    if (signal?.aborted) {
      onAbort();
      return;
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      finish(new Error(`Connection to ${host} timed out.`));
    }, Math.max(0, deadlineMs));

    lookup(rawHost).then(
      (entries) => finish(null, entries),
      () => finish(new Error(`Could not resolve ${host}.`)),
    );
  });
}

export function createCheckedFetch(opts: CheckedFetchOptions): CheckedFetch {
  const allowLoopback = opts.allowLoopback;
  const lookup = opts.lookup ?? defaultLookup;
  const connectMs = opts.timeouts?.connectMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const caOption: string | Buffer | Array<string | Buffer> | undefined =
    opts.ca === undefined ? undefined : Array.isArray(opts.ca) ? [...opts.ca] : (opts.ca as string | Buffer);

  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw notSent(makeAbortError());

    const { url, host, rawHost } = parseAndValidateUrl(input, allowLoopback);
    const method = (init?.method ?? "GET").toUpperCase();
    const { payload, isFormParams } = encodeBody(init?.body, method, host);
    const headers = buildRequestHeaders(init?.headers, url, payload, isFormParams);

    const startedAt = Date.now();
    const entries = await resolveWithDeadline(rawHost, host, lookup, signal, connectMs);

    if (entries.length === 0) {
      throw notSent(new Error(`Could not resolve ${host}.`));
    }

    const loopbackOnly = allowLoopback && isLocalhostName(rawHost);
    for (const entry of entries) {
      if (loopbackOnly ? !isLoopbackIp(entry.address) : isBlockedIp(entry.address)) {
        throw notSent(new Error(`Blocked address for ${host}.`));
      }
    }

    const first = entries[0]!;
    const firstFamily: 4 | 6 = isIP(first.address) === 6 ? 6 : 4;
    const other = entries.find((entry) => (isIP(entry.address) === 6 ? 6 : 4) !== firstFamily);
    const candidates: readonly LookupEntry[] = other ? [first, other] : [first];
    const isHttps = url.protocol === "https:";
    const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
    const path = `${url.pathname}${url.search}` || "/";

    const runAttempt = (chosen: LookupEntry, timeLimitMs: number): Promise<Response> =>
      new Promise<Response>((resolve, reject) => {
        const family: 4 | 6 = isIP(chosen.address) === 6 ? 6 : 4;
        let settled = false;
        let socketReady = false;
        let tcpConnected = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let req: http.ClientRequest | undefined;
        let watchedSocket: Socket | undefined;

        const clearConnectTimer = () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          watchedSocket?.removeListener("connect", onTcpConnected);
          watchedSocket?.removeListener("secureConnect", onSocketReady);
        };

        const clearConnectWait = () => {
          clearConnectTimer();
          signal?.removeEventListener("abort", onAbort);
        };

        const onSocketReady = () => {
          if (settled || socketReady) return;
          socketReady = true;
          // Stop the connect deadline once TCP (and TLS for https) is up; slow responses wait on init.signal only.
          clearConnectTimer();
        };

        const onTcpConnected = () => {
          if (settled) return;
          tcpConnected = true;
          if (!isHttps) onSocketReady();
        };

        const failConnect = (err: Error, retryable = true) => {
          if (settled) return;
          settled = true;
          clearConnectWait();
          if (req) {
            if (req.socket && !req.socket.destroyed) req.socket.destroy();
            if (!req.destroyed) req.destroy();
          }
          const finalErr = socketReady ? err : notSent(err);
          if (retryable && !tcpConnected) retryableConnectErrors.add(finalErr);
          reject(finalErr);
        };

        const onAbort = () => failConnect(makeAbortError(), false);

        if (signal?.aborted) {
          onAbort();
          return;
        }

        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          failConnect(new Error(`Connection to ${host} timed out.`));
        }, Math.max(0, timeLimitMs));

        const pinnedLookup: https.RequestOptions["lookup"] = (_hostname, lookupOpts, cb) => {
          // Node and Bun may request all addresses; always return the single checked address.
          if (typeof lookupOpts === "object" && lookupOpts !== null && lookupOpts.all) {
            cb(null, [{ address: chosen.address, family }]);
          } else {
            cb(null, chosen.address, family);
          }
        };

        const reqOptions: https.RequestOptions = {
          host: chosen.address,
          family,
          port,
          method,
          path,
          headers,
          agent: false,
          maxHeaderSize: MAX_HEADER_BYTES,
          lookup: pinnedLookup,
          ...(isHttps
            ? {
                rejectUnauthorized: true,
                ...(isIP(rawHost) === 0 ? { servername: rawHost } : {}),
                ...(caOption !== undefined ? { ca: caOption } : {}),
              }
            : {}),
        };

        const transport = isHttps ? https : http;
        req = transport.request(reqOptions, (res) => {
          if (settled) {
            res.destroy();
            req?.destroy();
            return;
          }
          onSocketReady();
          settled = true;
          clearConnectWait();

          if (signal?.aborted) {
            res.destroy();
            req?.destroy();
            reject(makeAbortError());
            return;
          }

          if (measureRawHeaders(res.rawHeaders) > MAX_HEADER_BYTES) {
            res.destroy();
            req?.destroy();
            reject(new Error(`Response headers from ${host} exceeded 64 KB.`));
            return;
          }

          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599) {
            res.destroy();
            req?.destroy();
            reject(new Error(`Invalid response status from ${host}.`));
            return;
          }

          if (init?.redirect === "error" && REDIRECT_STATUSES.has(status)) {
            res.destroy();
            req?.destroy();
            reject(new Error(`Redirect refused for ${host}.`));
            return;
          }

          const respHeaders = buildResponseHeaders(res.rawHeaders);
          const statusText = res.statusMessage ?? "";

          if (NULL_BODY_STATUSES.has(status) || method === "HEAD") {
            res.on("error", () => {});
            res.destroy();
            req?.destroy();
            resolve(new Response(null, { status, statusText, headers: respHeaders }));
            return;
          }

          let decoders: ReturnType<typeof createDecoders>;
          try {
            decoders = createDecoders(respHeaders.get("content-encoding"));
          } catch (err) {
            res.destroy();
            req?.destroy();
            reject(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          if (decoders) {
            respHeaders.delete("content-encoding");
            respHeaders.delete("content-length");
          }

          const bodyStream = buildBodyStream(req!, res, decoders ?? [], host, signal);
          resolve(new Response(bodyStream, { status, statusText, headers: respHeaders }));
        });

        req.on("socket", (socket) => {
          watchedSocket = socket;
          if (socket.connecting) {
            socket.once("connect", onTcpConnected);
          } else {
            tcpConnected = true;
            if (!isHttps) onSocketReady();
          }
          if (isHttps) socket.once("secureConnect", onSocketReady);
        });

        req.on("error", (err) => {
          if (settled) return;
          if (isHeaderOverflowError(err)) {
            failConnect(new Error(`Response headers from ${host} exceeded 64 KB.`));
          } else if (isHttps) {
            failConnect(new Error(`Secure connection to ${host} failed.`));
          } else {
            failConnect(new Error(`Connection to ${host} failed.`));
          }
        });

        if (payload !== undefined) req.write(payload);
        req.end();
      });

    for (let index = 0; index < candidates.length; index++) {
      if (signal?.aborted) throw notSent(makeAbortError());
      const remainingMs = Math.max(0, connectMs - (Date.now() - startedAt));
      const timeLimitMs = candidates.length === 2 && index === 0 ? Math.floor(remainingMs / 2) : remainingMs;
      try {
        return await runAttempt(candidates[index]!, timeLimitMs);
      } catch (err) {
        const canRetry = index + 1 < candidates.length && err instanceof Error && retryableConnectErrors.has(err);
        if (!canRetry) throw err;
      }
    }
    throw notSent(new Error(`Could not resolve ${host}.`));
  };
}
