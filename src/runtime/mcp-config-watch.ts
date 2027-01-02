import { statSync } from "node:fs";
import { join } from "node:path";
import { isFolderTrusted, trustedFoldersPath } from "../config/folder-trust.ts";
import { loadMcpServers, type McpLayerErrors } from "../config/mcp.ts";
import { trustStorePath } from "../config/trust.ts";
import { APP_DIR } from "../core/app-name.ts";
import type { McpConfig, McpServerEntry } from "../mcp/types.ts";
import type { OutsideLayer } from "../outside/item.ts";

const LAYER_ORDER: Record<OutsideLayer, number> = { user: 0, local: 1, project: 2 };

export interface McpWatchSnapshot {
  config: McpConfig;
  fingerprints: Map<string, string>;
  layerErrors: McpLayerErrors;
  trusted: boolean;
}

export interface McpConfigWatch {
  snapshot(): McpWatchSnapshot;
  seed(config: McpConfig, layerErrors?: McpLayerErrors): void;
  accept(config: McpConfig, layerErrors?: McpLayerErrors): void;
}

export function entryFingerprint(entry: McpServerEntry): string {
  const { item } = entry;
  return JSON.stringify({
    layer: item.layer,
    definedIn: item.definedIn,
    projectRoot: item.projectRoot ?? null,
    run: item.run,
    env: item.env,
    headers: item.headers,
    settings: item.settings,
  });
}

export function fingerprintsOf(config: McpConfig): Map<string, string> {
  return new Map(config.servers.map((entry) => [entry.item.name, entryFingerprint(entry)]));
}

export function layerReadError(layerErrors: McpLayerErrors, layer: OutsideLayer): string | null {
  for (const candidate of ["user", "local", "project"] as const) {
    if (LAYER_ORDER[candidate] > LAYER_ORDER[layer]) continue;
    const message = layerErrors[candidate];
    if (message !== undefined) return message;
  }
  return null;
}

export function sortMcpServers(entries: readonly McpServerEntry[]): McpServerEntry[] {
  return [...entries].sort(
    (a, b) =>
      LAYER_ORDER[a.item.layer] - LAYER_ORDER[b.item.layer] ||
      (a.item.name < b.item.name ? -1 : a.item.name > b.item.name ? 1 : 0),
  );
}

function configFileSignature(input: { stateDir: string; projectRoot: string; userPath: string }): string {
  const paths = [
    input.userPath,
    join(input.projectRoot, APP_DIR, "config.local.json"),
    join(input.projectRoot, APP_DIR, "config.json"),
    trustStorePath(input.stateDir),
    trustedFoldersPath(input.stateDir),
  ];
  const files = paths
    .map((path) => {
      try {
        const stat = statSync(path, { bigint: true });
        return `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`;
      } catch (err) {
        return `missing:${String((err as { code?: unknown } | null)?.code ?? "")}`;
      }
    })
    .join("|");
  return `${files}|trust:${isFolderTrusted(input.stateDir, input.projectRoot) ? 1 : 0}`;
}

function snapshotOf(config: McpConfig, layerErrors: McpLayerErrors, trusted: boolean): McpWatchSnapshot {
  return { config, fingerprints: fingerprintsOf(config), layerErrors: { ...layerErrors }, trusted };
}

export function createMcpConfigWatch(input: {
  stateDir: string;
  projectRoot: string;
  userPath: string;
}): McpConfigWatch {
  const initialSignature = configFileSignature(input);
  let cached: McpWatchSnapshot | null = null;
  let lastSignature: string | null = null;

  const read = (signature: string): McpWatchSnapshot => {
    const warnings: string[] = [];
    const layerErrors: McpLayerErrors = {};
    let config: McpConfig | null = null;
    try {
      config = loadMcpServers({
        userPath: input.userPath,
        projectRoot: input.projectRoot,
        stateDir: input.stateDir,
        warnings,
        layerErrors,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      layerErrors.user ??= message;
      layerErrors.local ??= message;
      layerErrors.project ??= message;
    }
    const trusted = isFolderTrusted(input.stateDir, input.projectRoot);
    const snapshot = snapshotOf(config ?? { servers: [], showInFull: [], errors: [] }, layerErrors, trusted);
    cached = snapshot;
    lastSignature = signature;
    return snapshot;
  };

  return {
    snapshot() {
      const signature = configFileSignature(input);
      if (cached !== null && lastSignature === signature) return cached;
      return read(signature);
    },

    seed(config, layerErrors = {}) {
      cached = snapshotOf(config, layerErrors, isFolderTrusted(input.stateDir, input.projectRoot));
      lastSignature = initialSignature;
    },

    accept(config, layerErrors) {
      const signature = configFileSignature(input);
      const errors: McpLayerErrors = layerErrors ? { ...layerErrors } : {};
      if (!layerErrors) {
        const warnings: string[] = [];
        try {
          loadMcpServers({
            userPath: input.userPath,
            projectRoot: input.projectRoot,
            stateDir: input.stateDir,
            warnings,
            layerErrors: errors,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.user ??= message;
          errors.local ??= message;
          errors.project ??= message;
        }
      }
      cached = snapshotOf(config, errors, isFolderTrusted(input.stateDir, input.projectRoot));
      lastSignature = signature;
    },
  };
}
