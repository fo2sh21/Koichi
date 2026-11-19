import type { QuotaBalance, QuotaReading } from "../../providers/quota-types.ts";
import { fetchQuotaJson, isRecord, quotaErrorReading, type QuotaHttpDeps } from "./http.ts";

const DEFAULT_BALANCE_URL = "https://api.deepseek.com/user/balance";
const SOURCE = "deepseek";

export type ReadDeepSeekBalanceDeps = QuotaHttpDeps;

export function parseDeepSeekBalance(body: unknown): QuotaBalance[] | null {
  if (!isRecord(body)) return null;
  if (typeof body.is_available !== "boolean") return null;
  if (!Array.isArray(body.balance_infos)) return null;

  const available = body.is_available === true;
  if (body.balance_infos.length === 0) {
    return [{ currency: "unknown", amount: 0, available }];
  }

  const balances: QuotaBalance[] = [];
  for (const item of body.balance_infos) {
    if (!isRecord(item)) continue;
    if (typeof item.currency !== "string" || item.currency.length === 0) continue;
    if (typeof item.total_balance !== "string" || item.total_balance.trim().length === 0) continue;
    const amount = Number(item.total_balance);
    if (!Number.isFinite(amount)) continue;
    balances.push({ currency: item.currency, amount, available });
  }
  return balances.length > 0 ? balances : null;
}

export async function readDeepSeekBalance(deps: ReadDeepSeekBalanceDeps): Promise<QuotaReading> {
  const fetched = await fetchQuotaJson({
    source: SOURCE,
    fetch: deps.fetch,
    url: deps.url ?? DEFAULT_BALANCE_URL,
    headers: {
      Authorization: `Bearer ${deps.apiKey}`,
      Accept: "application/json",
    },
    nowMs: deps.nowMs,
    timeoutMs: deps.timeoutMs,
  });
  if (!fetched.ok) return fetched.reading;

  const balances = parseDeepSeekBalance(fetched.body);
  if (!balances) return quotaErrorReading(SOURCE, deps.nowMs(), "malformed");
  return {
    source: SOURCE,
    fetchedAtMs: deps.nowMs(),
    windows: [],
    balances,
  };
}
