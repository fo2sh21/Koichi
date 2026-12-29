import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { GrowingBytes } from "./response-body.ts";

export interface LookupEntry {
  address: string;
  family: 4 | 6;
}

export interface FetchTarget {
  url: URL;
  ip: string;
  family: 4 | 6;
  hostHeader: string;
  servername: string;
  timeoutMs: number;
  maxBytes: number;
}

export interface RawFetchResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  truncated: boolean;
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  lookup?: (hostname: string) => Promise<readonly LookupEntry[]>;
  request?: (target: FetchTarget) => Promise<RawFetchResponse>;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
  truncated: boolean;
  redirects: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    num = ((num << 8) | octet) >>> 0;
  }
  return num;
}

function isBlockedIpv4Num(n: number): boolean {
  const first = n >>> 24;
  const top16 = n >>> 16;
  if (first === 0) return true;
  if (first === 10) return true;
  if ((n & 0xffc00000) >>> 0 === 0x64400000) return true;
  if (first === 127) return true;
  if (top16 === 0xa9fe) return true;
  if ((n & 0xfff00000) >>> 0 === 0xac100000) return true;
  if ((n >>> 8) === 0xc00000) return true;
  if ((n & 0xffffff00) >>> 0 === 0xc0000200) return true;
  if (top16 === 0xc0a8) return true;
  if ((n & 0xfffe0000) >>> 0 === 0xc6120000) return true;
  if ((n & 0xffffff00) >>> 0 === 0xc6336400) return true;
  if ((n & 0xffffff00) >>> 0 === 0xcb007100) return true;
  if ((n & 0xffffff00) >>> 0 === 0xc0586300) return true;
  if ((n & 0xf0000000) >>> 0 === 0xe0000000) return true;
  if ((n & 0xf0000000) >>> 0 === 0xf0000000) return true;
  return false;
}

function parseIpv6Side(side: string, allowTrailingIpv4: boolean): number[] | null {
  if (side === "") return [];
  const segs = side.split(":");
  const out: number[] = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (seg === "") return null;
    if (seg.includes(".")) {
      if (!allowTrailingIpv4 || i !== segs.length - 1) return null;
      const v4 = parseIpv4(seg);
      if (v4 === null) return null;
      out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(seg)) return null;
      out.push(parseInt(seg, 16));
    }
  }
  return out;
}

function parseIpv6(ip: string): Uint16Array | null {
  if (!ip || !/^[0-9a-fA-F:.]+$/.test(ip)) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const hasCompression = halves.length === 2;
  const left = parseIpv6Side(halves[0]!, !hasCompression);
  if (left === null) return null;
  const groups = new Uint16Array(8);
  if (!hasCompression) {
    if (left.length !== 8) return null;
    for (let i = 0; i < 8; i++) groups[i] = left[i]!;
    return groups;
  }
  const right = parseIpv6Side(halves[1]!, true);
  if (right === null || left.length + right.length >= 8) return null;
  for (let i = 0; i < left.length; i++) groups[i] = left[i]!;
  const rightStart = 8 - right.length;
  for (let i = 0; i < right.length; i++) groups[rightStart + i] = right[i]!;
  return groups;
}

function isBlockedIpv6Groups(g: Uint16Array): boolean {
  let allZero = true;
  for (let i = 0; i < 8; i++) {
    if (g[i] !== 0) {
      allZero = false;
      break;
    }
  }
  if (allZero) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return true;
  }
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  if ((g[0]! & 0xffc0) === 0xfec0) return true;
  if ((g[0]! & 0xff00) === 0xff00) return true;
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const v4 = (((g[6]! << 16) | g[7]!) >>> 0);
    return isBlockedIpv4Num(v4);
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const v4 = (((g[6]! << 16) | g[7]!) >>> 0);
    return isBlockedIpv4Num(v4);
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    const v4 = (((g[6]! << 16) | g[7]!) >>> 0);
    return isBlockedIpv4Num(v4);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const v4 = (((g[6]! << 16) | g[7]!) >>> 0);
    return isBlockedIpv4Num(v4);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return true;
  if (g[0] === 0x2001 && (g[1]! & 0xfff0) === 0x0010) return true;
  if (g[0] === 0x2001 && (g[1]! & 0xfff0) === 0x0020) return true;
  if (g[0] === 0x3fff && (g[1]! & 0xf000) === 0) return true;
  if (g[0] === 0x2002) {
    const v4 = (((g[1]! << 16) | g[2]!) >>> 0);
    return isBlockedIpv4Num(v4);
  }
  return false;
}

export function isBlockedIp(ip: string): boolean {
  if (typeof ip !== "string" || ip.length === 0) return true;
  const v4 = parseIpv4(ip);
  if (v4 !== null) return isBlockedIpv4Num(v4);
  const v6 = parseIpv6(ip);
  if (v6 !== null) return isBlockedIpv6Groups(v6);
  return true;
}

export function isLoopbackIp(ip: string): boolean {
  if (typeof ip !== "string" || ip.length === 0) return false;
  const v4 = parseIpv4(ip);
  if (v4 !== null) return (v4 >>> 24) === 127;
  const v6 = parseIpv6(ip);
  if (v6 === null) return false;
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1) {
    return true;
  }
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
    return (v6[6]! >>> 8) === 127;
  }
  return false;
}

function unbracketIpv6(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

export function validateFetchUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, reason: "url must be a non-empty string" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `disallowed protocol: ${url.protocol}` };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "URL credentials are not allowed" };
  }
  if (!url.hostname) {
    return { ok: false, reason: "URL hostname is empty" };
  }
  if (url.hostname.startsWith("[") && url.hostname.endsWith("]")) {
    const inner = url.hostname.slice(1, -1);
    if (isBlockedIp(inner)) {
      return { ok: false, reason: `SSRF blocked literal IP: ${inner}` };
    }
  } else if (parseIpv4(url.hostname) !== null || isIP(url.hostname) !== 0) {
    if (isBlockedIp(url.hostname)) {
      return { ok: false, reason: `SSRF blocked literal IP: ${url.hostname}` };
    }
  }
  return { ok: true, url };
}

async function defaultLookup(hostname: string): Promise<readonly LookupEntry[]> {
  const results = await dns.lookup(hostname, { all: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(val) ? val.join(", ") : val;
  }
  return out;
}

export function defaultRequest(target: FetchTarget): Promise<RawFetchResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const defaultPort = isHttps ? 443 : 80;
    const port = target.url.port ? Number(target.url.port) : defaultPort;
    const path = `${target.url.pathname}${target.url.search}` || "/";
    const headers: Record<string, string> = {
      Host: target.hostHeader,
      "User-Agent": "local-model-agent/1.0",
      Accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Encoding": "identity",
    };

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err: Error | null, res?: RawFetchResponse) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (err) reject(err);
      else if (res) resolve(res);
    };

    const reqOptions: https.RequestOptions = {
      host: target.ip,
      family: target.family,
      port,
      method: "GET",
      path,
      headers,
      // Connect by resolved IP so Node never re-resolves DNS, while keeping SNI on the hostname.
      ...(isHttps && isIP(target.servername) === 0 ? { servername: target.servername } : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      const body = new GrowingBytes();
      let truncated = false;
      const status = res.statusCode ?? 0;
      const respHeaders = normalizeHeaders(res.headers);

      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        const remaining = target.maxBytes - body.length;
        if (remaining <= 0) {
          truncated = true;
          res.destroy();
          finish(null, { status, headers: respHeaders, body: body.toBuffer(), truncated: true });
          return;
        }
        if (chunk.length > remaining) {
          body.append(chunk.subarray(0, remaining), target.maxBytes);
          truncated = true;
          res.destroy();
          finish(null, { status, headers: respHeaders, body: body.toBuffer(), truncated: true });
          return;
        }
        body.append(chunk, target.maxBytes);
      });

      res.on("end", () => {
        finish(null, { status, headers: respHeaders, body: body.toBuffer(), truncated });
      });

      res.on("error", (err) => {
        finish(err);
      });
    });

    timer = setTimeout(() => {
      const err = new Error(`request timed out after ${target.timeoutMs}ms`);
      req.destroy(err);
      finish(err);
    }, target.timeoutMs);

    req.on("error", (err) => {
      finish(err);
    });

    req.end();
  });
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower in headers) return headers[lower];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export async function safeFetch(rawUrl: string, opts?: SafeFetchOptions): Promise<SafeFetchResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const lookup = opts?.lookup ?? defaultLookup;
  const request = opts?.request ?? defaultRequest;

  let currentUrl = rawUrl;
  let redirects = 0;

  for (;;) {
    const validated = validateFetchUrl(currentUrl);
    if (!validated.ok) {
      throw new Error(validated.reason);
    }
    const url = validated.url;
    const rawHostname = unbracketIpv6(url.hostname);

    let entries: readonly LookupEntry[];
    if (parseIpv4(rawHostname) !== null) {
      entries = [{ address: rawHostname, family: 4 }];
    } else if (url.hostname.startsWith("[") && url.hostname.endsWith("]")) {
      entries = [{ address: rawHostname, family: 6 }];
    } else {
      entries = await lookup(rawHostname);
    }

    if (entries.length === 0) {
      throw new Error(`SSRF blocked: DNS lookup returned no addresses for ${rawHostname}`);
    }
    for (const entry of entries) {
      if (isBlockedIp(entry.address)) {
        throw new Error(`SSRF blocked: ${rawHostname} resolved to blocked IP ${entry.address}`);
      }
    }

    const chosen = entries[0]!;
    const res = await request({
      url,
      ip: chosen.address,
      family: chosen.family,
      hostHeader: url.host,
      servername: rawHostname,
      timeoutMs,
      maxBytes,
    });

    const location = getHeaderCaseInsensitive(res.headers, "location");
    if (REDIRECT_STATUSES.has(res.status) && location !== undefined && location !== "") {
      redirects += 1;
      if (redirects > maxRedirects) {
        throw new Error(`too many redirects (max ${maxRedirects})`);
      }
      currentUrl = new URL(location, url).toString();
      continue;
    }

    const contentType = getHeaderCaseInsensitive(res.headers, "content-type") ?? "";
    return {
      url: url.toString(),
      status: res.status,
      contentType,
      body: res.body,
      truncated: res.truncated,
      redirects,
    };
  }
}
