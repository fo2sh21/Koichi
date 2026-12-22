import { loadPriceCatalog } from "../providers/price-catalog.ts";
import { BUILT_IN, profileFor } from "../runtime/provider-registry.ts";
import { loadCliConfigOrError } from "../runtime/cli-config.ts";
import { splitSpec } from "../runtime/provider-registry.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { jsonRpcError } from "./sessions/errors.ts";

export interface ModelsList {
  providers: { id: string; configured: boolean; defaultModel?: string; keyEnv?: string; models: string[] }[];
  defaultProvider?: string;
}

export function listModels(stateDir: string, projectRoot: string, knownTools: ReadonlySet<string>, env: Record<string, string | undefined> = process.env): ModelsList {
  const loaded = loadCliConfigOrError(stateDir, projectRoot, knownTools);
  if (!loaded.ok) throw jsonRpcError(ERROR_CODES.invalid_state, loaded.output);
  const { op } = loaded;
  const configs = op.providers ?? {};
  const names = [...new Set([...Object.keys(BUILT_IN), ...Object.keys(configs)])];
  const catalog = loadPriceCatalog({ stateDir, fetchEnabled: false }).catalog;
  const providers: ModelsList["providers"] = [];
  for (const id of names) {
    const cfg = Object.hasOwn(configs, id) ? configs[id] : undefined;
    let profile;
    try {
      profile = profileFor(id, cfg);
    } catch {
      continue;
    }
    const key = (profile.apiKeyEnv ? env[profile.apiKeyEnv] : undefined) || cfg?.apiKey;
    const configured = !profile.keyRequired || (typeof key === "string" && key.length > 0);
    const preferred = [cfg?.model, profile.defaultModel].filter((m): m is string => typeof m === "string" && m.length > 0);
    const known = Object.keys(catalog[id]?.models ?? {}).sort();
    const models = [...new Set([...preferred, ...known])].slice(0, 4000);
    const defaultModel = cfg?.model ?? profile.defaultModel;
    providers.push({ id, configured, ...(defaultModel ? { defaultModel } : {}), ...(profile.apiKeyEnv ? { keyEnv: profile.apiKeyEnv } : {}), models });
  }
  providers.sort((a, b) => Number(b.configured) - Number(a.configured) || a.id.localeCompare(b.id));
  const defaultProvider = op.provider ? splitSpec(op.provider).name : undefined;
  return { providers, ...(defaultProvider ? { defaultProvider } : {}) };
}
