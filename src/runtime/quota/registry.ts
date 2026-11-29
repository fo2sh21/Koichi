import type { QuotaConfig } from "../../config/operator.ts";
import type { QuotaReading, QuotaSource } from "../../providers/quota-types.ts";
import { readAntigravityQuota } from "./antigravity.ts";
import { readClaudeQuota } from "./claude.ts";
import { readCodexQuota } from "./codex.ts";
import { readCopilotQuota } from "./copilot.ts";
import { sanitizeCliText } from "../cli-sanitize.ts";

export interface DisplayQuotaSource {
  name: string;
  restricted: boolean;
  read: (cfg?: QuotaConfig) => Promise<QuotaReading>;
}

export const DISPLAY_QUOTA_SOURCES: readonly DisplayQuotaSource[] = [
  {
    name: "antigravity",
    restricted: true,
    read: () => readAntigravityQuota(),
  },
  {
    name: "codex",
    restricted: false,
    read: () => readCodexQuota(),
  },
  {
    name: "claude",
    restricted: true,
    read: () => readClaudeQuota(),
  },
  {
    name: "copilot",
    restricted: true,
    read: (cfg) => readCopilotQuota({ config: cfg }),
  },
];

const warnedRestricted = new Set<string>();

export function restrictedWarningMessage(name: string): string {
  return `${name}: unofficial endpoint; the vendor may reject or limit it.`;
}

export function warnRestrictedOnce(
  name: string,
  emit: (line: string) => void = (line) => console.error(line),
): void {
  if (warnedRestricted.has(name)) return;
  warnedRestricted.add(name);
  emit(sanitizeCliText(restrictedWarningMessage(name)));
}

export function isDisplaySourceEnabled(source: DisplayQuotaSource, cfg?: QuotaConfig): boolean {
  const entry = cfg?.sources && Object.hasOwn(cfg.sources, source.name) ? cfg.sources[source.name] : undefined;
  if (source.restricted) {
    return entry?.enabled === true;
  }
  return entry?.enabled !== false;
}

export function enabledDisplaySources(
  cfg?: QuotaConfig,
  sources: readonly DisplayQuotaSource[] = DISPLAY_QUOTA_SOURCES,
  emit?: (line: string) => void,
): QuotaSource[] {
  return sources
    .filter((entry) => isDisplaySourceEnabled(entry, cfg))
    .map((entry) => ({
      provider: entry.name,
      read: () => {
        if (entry.restricted) {
          warnRestrictedOnce(entry.name, emit);
        }
        return entry.read(cfg);
      },
    }));
}
