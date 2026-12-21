import { DEFAULT_SOFT_WINDOW, windowFromLimits } from "../src/context/governor.ts";
import { defaultStateDir } from "../src/core/state-dir.ts";
import { loadPriceCatalog, lookupLimitsOrBundled } from "../src/providers/price-catalog.ts";
import type { DialectProfile } from "../src/providers/profiles.ts";

export function withModelWindow(profile: DialectProfile, model = profile.defaultModel, stateDir = defaultStateDir()): DialectProfile {
  const catalog = loadPriceCatalog({ stateDir, fetchEnabled: false }).catalog;
  const limit = model === undefined ? undefined : lookupLimitsOrBundled(catalog, profile.id, model);
  const softWindow = profile.governor?.softWindow ?? DEFAULT_SOFT_WINDOW;
  if (!limit) return { ...profile, governor: { ...profile.governor, softWindow } };
  return { ...profile, governor: { ...profile.governor, effectiveWindow: windowFromLimits(limit, profile.maxOutputTokens), softWindow } };
}
