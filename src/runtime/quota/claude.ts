import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QuotaReading, QuotaWindow } from "../../providers/quota-types.ts";
import { fetchQuotaJson, isRecord, quotaErrorReading } from "./http.ts";

const SOURCE = "claude";
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const BETA_HEADER = "oauth-2025-04-20";
const REQUIRED_SCOPE = "user:profile";
const AUTH_HINT = "sign in with Claude Code again";
const SCOPE_HINT = "this login lacks the user:profile scope; sign in with Claude Code (not setup-token)";
const NO_LIMITS_HINT = "no plan limits reported";

const WINDOW_KEYS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const;

export interface ReadClaudeQuotaDeps {
  fetch?: typeof fetch;
  nowMs?: () => number;
  homeDir?: () => string;
  readFile?: (path: string) => string;
  timeoutMs?: number;
}

type ClaudeCredentialsResult =
  | { ok: true; accessToken: string }
  | { ok: false; kind: "auth" | "malformed"; hint?: string };

function readClaudeCredentials(
  credentialsPath: string,
  readFile: (path: string) => string,
): ClaudeCredentialsResult {
  let rawText: string;
  try {
    rawText = readFile(credentialsPath);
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

  const oauth = parsed.claudeAiOauth;
  if (!isRecord(oauth) || typeof oauth.accessToken !== "string" || oauth.accessToken.trim().length === 0) {
    return { ok: false, kind: "auth", hint: AUTH_HINT };
  }

  if (Array.isArray(oauth.scopes) && !oauth.scopes.includes(REQUIRED_SCOPE)) {
    return { ok: false, kind: "auth", hint: SCOPE_HINT };
  }

  return { ok: true, accessToken: oauth.accessToken };
}

function parseResetsAt(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

export function parseClaudeQuota(body: unknown): QuotaWindow[] | null {
  if (!isRecord(body)) {
    return null;
  }

  const windows: QuotaWindow[] = [];
  for (const id of WINDOW_KEYS) {
    const raw = body[id];
    if (!isRecord(raw)) continue;
    if (typeof raw.utilization !== "number" || !Number.isFinite(raw.utilization)) continue;
    const percent = Math.min(100, Math.max(0, raw.utilization));
    const limited = percent >= 100;
    const resetsAt = parseResetsAt(raw.resets_at);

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

export async function readClaudeQuota(deps: ReadClaudeQuotaDeps = {}): Promise<QuotaReading> {
  const nowMs = deps.nowMs ?? Date.now;
  const homeDir = deps.homeDir ?? homedir;
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const credentialsPath = join(homeDir(), ".claude", ".credentials.json");
  const creds = readClaudeCredentials(credentialsPath, readFile);
  if (!creds.ok) {
    return quotaErrorReading(SOURCE, nowMs(), creds.kind, undefined, creds.hint);
  }

  const fetched = await fetchQuotaJson({
    source: SOURCE,
    fetch: fetchImpl,
    url: USAGE_URL,
    method: "GET",
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      "anthropic-beta": BETA_HEADER,
      Accept: "application/json",
    },
    nowMs,
    timeoutMs: deps.timeoutMs,
    mapStatus: (status) => (status === 401 || status === 403 ? "auth" : null),
    hintFor: (kind) => (kind === "auth" ? AUTH_HINT : undefined),
  });
  if (!fetched.ok) return fetched.reading;

  const windows = parseClaudeQuota(fetched.body);
  if (!windows) {
    return quotaErrorReading(
      SOURCE,
      nowMs(),
      "malformed",
      undefined,
      isRecord(fetched.body) ? NO_LIMITS_HINT : undefined,
    );
  }

  return {
    source: SOURCE,
    fetchedAtMs: nowMs(),
    windows,
  };
}
