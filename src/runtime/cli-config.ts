import { effectiveCodeGraph } from "../config/code-graph-config.ts";
import type { ToolCatalog } from "../tools/catalog.ts";
import { catalogExecOpts } from "../tools/code-graph-registry.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import { sanitizeCliText } from "./cli-sanitize.ts";
import { loadCliOperatorConfig, type CliOperatorConfig } from "./operator-setup.ts";

export type CliConfigLoad =
  | { ok: true; op: CliOperatorConfig }
  | { ok: false; exitCode: 2; output: string };

export function loadCliConfigOrError(
  stateDir: string,
  projectRoot: string,
  knownTools: ReadonlySet<string>,
): CliConfigLoad {
  try {
    return { ok: true, op: loadCliOperatorConfig(stateDir, projectRoot, knownTools) };
  } catch (e) {
    return { ok: false, exitCode: 2, output: sanitizeCliText(e instanceof Error ? e.message : String(e)) };
  }
}

export type ProjectRegistryLoad =
  | { ok: true; registry: ToolRegistry }
  | { ok: false; exitCode: 2; output: string };

export function loadProjectRegistry(
  catalog: ToolCatalog,
  stateDir: string,
  projectRoot: string,
): ProjectRegistryLoad {
  const loaded = loadCliConfigOrError(stateDir, projectRoot, catalog.knownTools);
  if (!loaded.ok) return loaded;
  const { op } = loaded;
  return { ok: true, registry: catalogExecOpts(catalog, effectiveCodeGraph(op.codeGraph, op.codeMode)).registry };
}
