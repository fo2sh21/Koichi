import { windowFromLimits } from "../src/context/governor.ts";
import { defaultStateDir } from "../src/core/state-dir.ts";
import { loadPriceCatalog, lookupLimits } from "../src/providers/price-catalog.ts";
import type { DialectProfile } from "../src/providers/profiles.ts";

export function withModelWindow(profile: DialectProfile, model = profile.defaultModel, stateDir = defaultStateDir()): DialectProfile {
  const catalog = loadPriceCatalog({ stateDir, fetchEnabled: false }).catalog;
  const limit = model === undefined ? undefined : lookupLimits(catalog, profile.id, model);
  if (!limit) return profile;
  return { ...profile, governor: { ...profile.governor, effectiveWindow: windowFromLimits(limit, profile.maxOutputTokens) } };
}
