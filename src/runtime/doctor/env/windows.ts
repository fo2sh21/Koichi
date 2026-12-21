import type { OperatorConfig } from "../../../config/operator.ts";
import { DEFAULT_SOFT_WINDOW, isValidSoftWindow, resolveGovernor, windowFromLimits } from "../../../context/governor.ts";
import { loadPriceCatalog, lookupLimitsOrBundled } from "../../../providers/price-catalog.ts";
import type { DialectProfile } from "../../../providers/profiles.ts";

export interface WindowView {
  real: number | null;
  soft: number;
  reminderTokens?: number;
  soonTokens?: number;
  nowTokens?: number;
}

export function windowView(stateDir: string, config: OperatorConfig | undefined, profile: DialectProfile, name: string, model: string | null): WindowView {
  const entry = config?.providers && Object.hasOwn(config.providers, name) ? config.providers[name] : undefined;
  let real = entry?.effectiveWindow ?? profile.governor?.effectiveWindow ?? null;
  if (real === null && model !== null) {
    const catalog = loadPriceCatalog({ stateDir, fetchEnabled: false }).catalog;
    const priceProviders = config?.pricing?.providers;
    const catalogProvider = priceProviders && Object.hasOwn(priceProviders, name) ? priceProviders[name]! : profile.id;
    const limit = lookupLimitsOrBundled(catalog, catalogProvider, model);
    if (limit) real = windowFromLimits(limit, entry?.maxOutputTokens ?? profile.maxOutputTokens);
  }
  const candidate = entry?.softWindow ?? config?.context?.softWindow ?? profile.governor?.softWindow;
  const soft = candidate !== undefined && isValidSoftWindow(candidate) ? candidate : DEFAULT_SOFT_WINDOW;
  const g = resolveGovernor({ ...(real !== null ? { effectiveWindow: real } : {}), softWindow: soft });
  return {
    real,
    soft,
    ...(g.reminderTokens !== undefined ? { reminderTokens: g.reminderTokens } : {}),
    ...(g.soonTokens !== undefined ? { soonTokens: g.soonTokens } : {}),
    ...(g.nowTokens !== undefined ? { nowTokens: g.nowTokens } : {}),
  };
}

const k = (n: number): string => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : `${Math.round(n / 1000)}k`);

export function describeWindow(w: WindowView): string {
  const real = w.real === null ? "model window unknown" : `model window ${k(w.real)}`;
  const reminder = w.reminderTokens !== undefined && w.soonTokens !== undefined && w.reminderTokens < w.soonTokens ? `, reminds at ${k(w.reminderTokens)}` : "";
  const at = w.soonTokens !== undefined && w.nowTokens !== undefined ? `, compacts at ${k(w.soonTokens)}/${k(w.nowTokens)}` : "";
  return `${real}, soft window ${k(w.soft)}${reminder}${at}`;
}
