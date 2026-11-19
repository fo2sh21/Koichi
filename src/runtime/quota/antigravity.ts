import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QuotaReading, QuotaWindow } from "../../providers/quota-types.ts";
import { fetchQuotaJson, isRecord, quotaErrorReading } from "./http.ts";

const SOURCE = "antigravity";
const ENDPOINT_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";

export interface AntigravityStat {
  mtimeMs: number;
  isFile?: () => boolean;
}

export interface ReadAntigravityQuotaDeps {
  fetch?: typeof fetch;
  nowMs?: () => number;
  homeDir?: () => string;
  listDir?: (dir: string) => string[];
  stat?: (path: string) => AntigravityStat;
  readFile?: (path: string) => string;
  timeoutMs?: number;
}

type HubCredentialsResult =
  | { ok: true; port: number; csrfToken: string }
  | { ok: false; kind: "network" | "malformed"; hint?: string };

function findNewestHubFile(
  daemonDir: string,
  listDir: (dir: string) => string[],
  stat: (path: string) => AntigravityStat,
): string | null {
  let entries: string[];
  try {
    entries = listDir(daemonDir);
  } catch {
    return null;
  }

  let newestPath: string | null = null;
  let newestMtime = -Infinity;

  for (const name of entries) {
    if (!name.startsWith("hub_") || !name.endsWith(".json")) continue;
    const fullPath = join(daemonDir, name);
    try {
      const info = stat(fullPath);
      if (typeof info.isFile === "function" && !info.isFile()) continue;
      if (!Number.isFinite(info.mtimeMs)) continue;
      if (info.mtimeMs > newestMtime) {
        newestMtime = info.mtimeMs;
        newestPath = fullPath;
      }
    } catch {
      continue;
    }
  }

  return newestPath;
}

function readHubCredentials(
  hubPath: string,
  readFile: (path: string) => string,
): HubCredentialsResult {
  let rawText: string;
  try {
    rawText = readFile(hubPath);
  } catch {
    return { ok: false, kind: "network", hint: "start Antigravity" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, kind: "malformed" };
  }

  if (!isRecord(parsed)) {
    return { ok: false, kind: "malformed" };
  }
  const { httpPort, csrfToken } = parsed;
  if (
    typeof httpPort !== "number" ||
    !Number.isInteger(httpPort) ||
    httpPort < 1 ||
    httpPort > 65535 ||
    typeof csrfToken !== "string" ||
    csrfToken.length === 0
  ) {
    return { ok: false, kind: "malformed" };
  }

  return { ok: true, port: httpPort, csrfToken };
}

export function parseAntigravityQuota(body: unknown): QuotaWindow[] | null {
  if (!isRecord(body) || !isRecord(body.response) || !Array.isArray(body.response.groups)) {
    return null;
  }

  const windows: QuotaWindow[] = [];
  for (const group of body.response.groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      if (typeof bucket.bucketId !== "string" || bucket.bucketId.length === 0) continue;
      if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) continue;

      const clamped = Math.min(100, Math.max(0, (1 - bucket.remainingFraction) * 100));
      // Round away IEEE-754 representation noise (e.g. (1 - 0.68) * 100 === 31.999999999999996).
      const percent = Math.round(clamped * 1_000_000) / 1_000_000;
      const limited = bucket.remainingFraction <= 0;
      const resetsAt =
        typeof bucket.resetTime === "string" && Number.isFinite(Date.parse(bucket.resetTime))
          ? bucket.resetTime
          : null;

      windows.push({
        id: bucket.bucketId,
        percent,
        resetsAt,
        limited,
        confidence: "reported",
      });
    }
  }

  return windows.length > 0 ? windows : null;
}

export async function readAntigravityQuota(deps: ReadAntigravityQuotaDeps = {}): Promise<QuotaReading> {
  const nowMs = deps.nowMs ?? Date.now;
  const homeDir = deps.homeDir ?? homedir;
  const listDir = deps.listDir ?? readdirSync;
  const stat = deps.stat ?? statSync;
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const daemonDir = join(homeDir(), ".gemini", "antigravity", "daemon");
  const hubPath = findNewestHubFile(daemonDir, listDir, stat);
  if (!hubPath) {
    return quotaErrorReading(SOURCE, nowMs(), "network", undefined, "start Antigravity");
  }

  const creds = readHubCredentials(hubPath, readFile);
  if (!creds.ok) {
    return quotaErrorReading(SOURCE, nowMs(), creds.kind, undefined, creds.hint);
  }

  const fetched = await fetchQuotaJson({
    source: SOURCE,
    fetch: fetchImpl,
    url: `http://127.0.0.1:${creds.port}${ENDPOINT_PATH}`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-codeium-csrf-token": creds.csrfToken,
    },
    body: "{}",
    nowMs,
    timeoutMs: deps.timeoutMs,
    mapStatus: (status) => (status === 401 || status === 403 ? "auth" : null),
    hintFor: (kind) => {
      if (kind === "auth") return "sign in with Antigravity again";
      if (kind === "network") return "start Antigravity";
      return undefined;
    },
  });
  if (!fetched.ok) return fetched.reading;

  const windows = parseAntigravityQuota(fetched.body);
  if (!windows) return quotaErrorReading(SOURCE, nowMs(), "malformed");

  return {
    source: SOURCE,
    fetchedAtMs: nowMs(),
    windows,
  };
}
