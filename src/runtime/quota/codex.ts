import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QuotaReading, QuotaWindow } from "../../providers/quota-types.ts";
import { fetchQuotaJson, isRecord, quotaErrorReading } from "./http.ts";

const SOURCE = "codex";
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const AUTH_HINT = "sign in with Codex CLI again";

export interface ReadCodexQuotaDeps {
  fetch?: typeof fetch;
  nowMs?: () => number;
  homeDir?: () => string;
  readFile?: (path: string) => string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

type CodexCredentialsResult =
  | { ok: true; accessToken: string; accountId?: string }
  | { ok: false; kind: "auth" | "malformed"; hint?: string };

function resolveCodexAuthPath(
  homeDir: () => string,
  env: Record<string, string | undefined>,
): string {
  const codexHome = env.CODEX_HOME;
  if (typeof codexHome === "string" && codexHome.length > 0) {
    return join(codexHome, "auth.json");
  }
  return join(homeDir(), ".codex", "auth.json");
}

function readCodexCredentials(
  authPath: string,
  readFile: (path: string) => string,
): CodexCredentialsResult {
  let rawText: string;
  try {
    rawText = readFile(authPath);
  } catch {
    return { ok: false, kind: "auth", hint: AUTH_HINT };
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

  const tokens = parsed.tokens;
  if (!isRecord(tokens) || typeof tokens.access_token !== "string" || tokens.access_token.trim().length === 0) {
    return { ok: false, kind: "auth", hint: AUTH_HINT };
  }

  const accountId =
    typeof tokens.account_id === "string" && tokens.account_id.length > 0 ? tokens.account_id : undefined;

  return {
    ok: true,
    accessToken: tokens.access_token,
    ...(accountId !== undefined ? { accountId } : {}),
  };
}

function formatResetAt(resetAt: unknown): string | null {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) {
    return null;
  }
  const date = new Date(resetAt * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function parseCodexQuota(body: unknown): QuotaWindow[] | null {
  if (!isRecord(body) || !isRecord(body.rate_limit)) {
    return null;
  }

  const rateLimit = body.rate_limit;
  const limitReached = rateLimit.limit_reached === true;
  const entries: ReadonlyArray<readonly [string, unknown]> = [
    ["primary", rateLimit.primary_window],
    ["secondary", rateLimit.secondary_window],
  ];

  const windows: QuotaWindow[] = [];
  for (const [id, raw] of entries) {
    if (!isRecord(raw)) continue;
    if (typeof raw.used_percent !== "number" || !Number.isFinite(raw.used_percent)) continue;
    const percent = Math.min(100, Math.max(0, raw.used_percent));
    const limited = percent >= 100 || limitReached;
    const resetsAt = formatResetAt(raw.reset_at);

    windows.push({
      id,
      percent,
      resetsAt,
      limited,
      confidence: "reported",
    });
  }

  return windows.length > 0 ? windows : null;
}

export async function readCodexQuota(deps: ReadCodexQuotaDeps = {}): Promise<QuotaReading> {
  const nowMs = deps.nowMs ?? Date.now;
  const homeDir = deps.homeDir ?? homedir;
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const authPath = resolveCodexAuthPath(homeDir, env);
  const creds = readCodexCredentials(authPath, readFile);
  if (!creds.ok) {
    return quotaErrorReading(SOURCE, nowMs(), creds.kind, undefined, creds.hint);
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${creds.accessToken}`,
  };
  if (creds.accountId !== undefined) {
    headers["ChatGPT-Account-Id"] = creds.accountId;
  }

  const fetched = await fetchQuotaJson({
    source: SOURCE,
    fetch: fetchImpl,
    url: USAGE_URL,
    method: "GET",
    headers,
    nowMs,
    timeoutMs: deps.timeoutMs,
    mapStatus: (status) => (status === 401 || status === 403 ? "auth" : null),
    hintFor: (kind) => (kind === "auth" ? AUTH_HINT : undefined),
  });
  if (!fetched.ok) return fetched.reading;

  const windows = parseCodexQuota(fetched.body);
  if (!windows) return quotaErrorReading(SOURCE, nowMs(), "malformed");

  return {
    source: SOURCE,
    fetchedAtMs: nowMs(),
    windows,
  };
}
