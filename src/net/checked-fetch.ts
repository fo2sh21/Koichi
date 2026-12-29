import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Readable, Transform } from "node:stream";
import zlib from "node:zlib";
import type { CheckedFetch } from "../mcp/link.ts";
import { isBlockedIp, isLoopbackIp, type LookupEntry } from "./ssrf.ts";

export interface CheckedFetchTimeouts {
  connectMs?: number;
}

export interface CheckedFetchOptions {
  allowLoopback: boolean;
  lookup?: (hostname: string) => Promise<readonly LookupEntry[]>;
  timeouts?: CheckedFetchTimeouts;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const MAX_HEADER_BYTES = 64 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function makeAbortError(): DOMException {
  return new DOMException("Request aborted.", "AbortError");
}

function unbracketIpv6(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isLocalhostName(rawHost: string): boolean {
  return rawHost === "localhost" || rawHost === "127.0.0.1" || rawHost === "::1";
}

function isHeaderOverflowError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "HPE_HEADER_OVERFLOW";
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
    throw new Error("Invalid URL.");
  }

  const host = url.hostname;
  if (url.protocol === "http:") {
    if (!allowLoopback || !isLocalhostName(unbracketIpv6(host))) {
      throw new Error(host ? `Plain HTTP is not allowed for ${host}.` : "Plain HTTP is not allowed.");
    }
  } else if (url.protocol !== "https:") {
    throw new Error(host ? `Only HTTPS connections are allowed for ${host}.` : "Only HTTPS connections are allowed.");
  }

  if (!host) {
    throw new Error("Invalid URL.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`URLs with a username or password are not allowed for ${host}.`);
  }

  return { url, host, rawHost: unbracketIpv6(host) };
}

function encodeBody(body: BodyInit | null | undefined, method: string, host: string): { payload: Buffer | undefined; isFormParams: boolean } {
  if (body === undefined || body === null) {
    return { payload: undefined, isFormParams: false };
  }
  if (method === "GET" || method === "HEAD") {
    throw new TypeError(`Request with ${method} method cannot have a body for ${host}.`);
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
  throw new TypeError(`Unsupported request body for ${host}.`);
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

function createDecoders(encodingHeader: string | null): Transform[] | null {
  if (!encodingHeader) return null;
  const encodings = encodingHeader
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== "identity");
  if (encodings.length === 0) return null;

  const decoders: Transform[] = [];
  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i]!;
    if (enc === "gzip" || enc === "x-gzip") {
      decoders.push(zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH }));
    } else if (enc === "deflate") {
      decoders.push(zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH }));
    } else if (enc === "br") {
      decoders.push(zlib.createBrotliDecompress({ flush: zlib.constants.BROTLI_OPERATION_FLUSH }));
    } else {
      return null;
    }
  }
  return decoders;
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

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (err: Error | null, entries?: readonly LookupEntry[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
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

function buildBodyStream(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  decoders: Transform[],
  host: string,
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
  const pipeline: Readable[] = [res, ...decoders];
  for (let i = 0; i < decoders.length; i++) {
    pipeline[i]!.pipe(decoders[i]!);
  }
  const source: Readable = decoders.length > 0 ? decoders[decoders.length - 1]! : res;

  let finished = false;
  let reading = false;
  let onData: ((chunk: Buffer) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onClose: (() => void) | undefined;
  let onResClose: (() => void) | undefined;
  let onAborted: (() => void) | undefined;
  let onAbort: (() => void) | undefined;
  const errorHandlers: Array<{ stream: Readable; fn: () => void }> = [];

  const detach = () => {
    signal?.removeEventListener("abort", onAbort!);
    if (onData) source.removeListener("data", onData);
    if (onEnd) source.removeListener("end", onEnd);
    if (onClose) source.removeListener("close", onClose);
    if (onResClose) res.removeListener("close", onResClose);
    if (onAborted) res.removeListener("aborted", onAborted);
    for (const { stream, fn } of errorHandlers) {
      stream.removeListener("error", fn);
      // Keep a no-op error listener after detach so destroying the stream cannot raise an uncaught error.
      stream.on("error", () => {});
    }
  };

  const destroyAll = () => {
    for (let i = pipeline.length - 1; i >= 0; i--) {
      const s = pipeline[i]!;
      if (!s.destroyed) s.destroy();
    }
    if (req.socket && !req.socket.destroyed) req.socket.destroy();
    if (!req.destroyed) req.destroy();
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const fail = (err: Error) => {
          if (finished) return;
          finished = true;
          detach();
          destroyAll();
          try {
            controller.error(err);
          } catch {}
        };

        const close = () => {
          if (finished) return;
          finished = true;
          detach();
          try {
            controller.close();
          } catch {}
        };

        onData = (chunk: Buffer) => {
          if (finished) return;
          // Copy out of Node's pooled Buffer slab so callers never share or retain it.
          const copy = new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
          controller.enqueue(copy);
          if ((controller.desiredSize ?? 0) <= 0) {
            reading = false;
            source.pause();
          }
        };

        onEnd = close;
        onAborted = () => fail(new Error(`Connection to ${host} closed unexpectedly.`));
        onClose = () => {
          if (finished) return;
          const cleanEnd = source === res ? res.complete : source.readableEnded;
          if (cleanEnd) close();
          else fail(new Error(`Connection to ${host} closed unexpectedly.`));
        };
        onResClose = () => {
          if (finished || source === res || res.complete) return;
          fail(new Error(`Connection to ${host} closed unexpectedly.`));
        };
        onAbort = () => fail(makeAbortError());

        for (const stream of pipeline) {
          const fn = () => fail(new Error(`Reading response from ${host} failed.`));
          errorHandlers.push({ stream, fn });
          stream.on("error", fn);
        }

        if (signal?.aborted) {
          onAbort();
          return;
        }

        signal?.addEventListener("abort", onAbort, { once: true });
        res.on("aborted", onAborted);
        if (source !== res) res.on("close", onResClose);
        source.on("data", onData);
        source.pause();
        source.on("end", onEnd);
        source.on("close", onClose);
      },
      pull() {
        if (finished || reading) return;
        reading = true;
        source.resume();
      },
      cancel() {
        if (finished) return;
        finished = true;
        detach();
        destroyAll();
      },
    },
    { highWaterMark: 1 },
  );
}

export function createCheckedFetch(opts: CheckedFetchOptions): CheckedFetch {
  const allowLoopback = opts.allowLoopback;
  const lookup = opts.lookup ?? defaultLookup;
  const connectMs = opts.timeouts?.connectMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw makeAbortError();

    const { url, host, rawHost } = parseAndValidateUrl(input, allowLoopback);
    const method = (init?.method ?? "GET").toUpperCase();
    const { payload, isFormParams } = encodeBody(init?.body, method, host);
    const headers = buildRequestHeaders(init?.headers, url, payload, isFormParams);

    const startedAt = Date.now();
    const entries = await resolveWithDeadline(rawHost, host, lookup, signal, connectMs);

    if (entries.length === 0) {
      throw new Error(`Could not resolve ${host}.`);
    }

    const loopbackOnly = allowLoopback && isLocalhostName(rawHost);
    for (const entry of entries) {
      if (loopbackOnly ? !isLoopbackIp(entry.address) : isBlockedIp(entry.address)) {
        throw new Error(`Blocked address for ${host}.`);
      }
    }

    const chosen = entries[0]!;
    const family: 4 | 6 = isIP(chosen.address) === 6 ? 6 : 4;
    const isHttps = url.protocol === "https:";
    const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
    const path = `${url.pathname}${url.search}` || "/";
    const remainingMs = Math.max(0, connectMs - (Date.now() - startedAt));

    if (signal?.aborted) throw makeAbortError();

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let req: http.ClientRequest | undefined;

      const clearConnectWait = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      const failConnect = (err: Error) => {
        if (settled) return;
        settled = true;
        clearConnectWait();
        if (req) {
          if (req.socket && !req.socket.destroyed) req.socket.destroy();
          if (!req.destroyed) req.destroy();
        }
        reject(err);
      };

      const onAbort = () => failConnect(makeAbortError());

      if (signal?.aborted) {
        onAbort();
        return;
      }

      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        failConnect(new Error(`Connection to ${host} timed out.`));
      }, remainingMs);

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
        ...(isHttps && isIP(rawHost) === 0 ? { servername: rawHost } : {}),
      };

      const transport = isHttps ? https : http;
      req = transport.request(reqOptions, (res) => {
        if (settled) {
          res.destroy();
          req?.destroy();
          return;
        }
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
          res.resume();
          resolve(new Response(null, { status, statusText, headers: respHeaders }));
          return;
        }

        const decoders = createDecoders(respHeaders.get("content-encoding"));
        if (decoders) {
          respHeaders.delete("content-encoding");
          respHeaders.delete("content-length");
        }

        const bodyStream = buildBodyStream(req!, res, decoders ?? [], host, signal);
        resolve(new Response(bodyStream, { status, statusText, headers: respHeaders }));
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
  };
}
