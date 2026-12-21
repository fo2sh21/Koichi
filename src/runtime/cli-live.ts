import type { ToolCatalog } from "../tools/catalog.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { liveModel } from "./live-model.ts";
import { loadCliOperatorConfig } from "./operator-setup.ts";
import { sanitizeCliText } from "./cli-sanitize.ts";
import { loadRegistryPriceCatalog, splitSpec } from "./provider-registry.ts";
import { buildQuotaGate, quotaChain } from "./quota-gate.ts";

export function resolveCliLiveOptions(
  catalog: ToolCatalog,
  flagProviders: string[],
  stateDir: string,
  projectRoot: string,
  overrides?: { effort?: "low" | "medium" | "high" | "xhigh" | "max" },
):
  | {
      ok: true;
      op: ReturnType<typeof loadCliOperatorConfig>;
      primaryId: string;
      modelOpts: ReturnType<typeof liveModel>;
      quota: ReturnType<typeof buildQuotaGate>;
    }
  | { ok: false; exitCode: number; output: string } {
  let op: ReturnType<typeof loadCliOperatorConfig>;
  try {
    op = loadCliOperatorConfig(stateDir, projectRoot, catalog.knownTools);
  } catch (e) {
    return { ok: false, exitCode: 2, output: sanitizeCliText(e instanceof Error ? e.message : String(e)) };
  }
  for (const w of op.warnings) console.error(sanitizeCliText(w));
  const primarySpec = flagProviders.length > 0 ? flagProviders[flagProviders.length - 1] : op.provider;
  const primaryId = splitSpec(primarySpec ?? "opencode-go").name;
  const priceCatalog = loadRegistryPriceCatalog({ stateDir, pricing: op.pricing });
  const providers = overrides?.effort
    ? { ...op.providers, [primaryId]: { ...(op.providers && Object.hasOwn(op.providers, primaryId) ? op.providers[primaryId] : {}), effort: overrides.effort } }
    : op.providers;
  let modelOpts: ReturnType<typeof liveModel>;
  try {
    const softWindow = op.softWindow;
    modelOpts = liveModel(providers, op.fallback, { catalog: priceCatalog, pricing: op.pricing, stateDir, ...(softWindow !== undefined ? { softWindow } : {}) }, primarySpec);
  } catch (e) {
    return { ok: false, exitCode: 2, output: sanitizeCliText(e instanceof Error ? e.message : String(e)) };
  }
  const quota = buildQuotaGate(quotaChain(op.fallback, primaryId), op.providers, op.quota);
  return { ok: true, op, primaryId, modelOpts, quota };
}

export function warnIfProviderSwitched(db: Database, runId: string, primaryId: string): void {
  const rows = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'model.request'")
    .all(runId) as { payload: string }[];
  if (rows.length === 0) return;
  const prior = new Set<string>();
  for (const row of rows) {
    try {
      const p = (JSON.parse(row.payload) as { provider?: unknown }).provider;
      if (typeof p === "string" && p.length > 0) prior.add(p);
    } catch {}
  }
  if (prior.has(primaryId)) return;
  const prev = prior.size > 0 ? ` (previous requests used ${[...prior].join(", ")})` : "";
  console.error(
    sanitizeCliText(
      `warning: resuming run ${runId} with provider "${primaryId}"${prev}; switching provider mid-run loses the cache and may drop reasoning`,
    ),
  );
}
