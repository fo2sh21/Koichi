import { effectiveCodeGraph } from "../../config/code-graph-config.ts";
import { catalogExecOpts } from "../../tools/code-graph-registry.ts";
import { loadProjectPolicy, policyFilePath } from "../../gateway/policy.ts";
import { DEFAULT_TABLE } from "../../gateway/permissions/table.ts";
import { mergePermissions, PERM_CATEGORIES, PERM_MODES, type MergedPermissions } from "../../gateway/permissions/config.ts";
import { userConfigPath } from "../../config/operator.ts";
import { resolveCliLiveOptions } from "../../runtime/cli-live.ts";
import { jsonRpcError } from "./errors.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { requireSession, type SessionDeps } from "./turns.ts";

export function resolveSessionPermissions(deps: SessionDeps, sessionId: string): {
  merged: MergedPermissions;
  policyNote: string;
} {
  const session = requireSession(deps, sessionId);
  const live = resolveCliLiveOptions(deps.catalog, 
    session.model ? [session.model] : [],
    deps.stateDir,
    session.projectRoot,
    session.effort ? { effort: session.effort } : undefined,
  );
  if (!live.ok) throw jsonRpcError(ERROR_CODES.invalid_params, live.output);
  const policy = loadProjectPolicy(deps.stateDir, session.projectRoot, catalogExecOpts(deps.catalog, effectiveCodeGraph(live.op.codeGraph, live.op.codeMode)).registry.version);
  const policyNote =
    policy.status === "approved"
      ? `project policy approved (${policyFilePath(session.projectRoot)})`
      : `project policy ${policy.status}${policy.status === "none" ? "" : `: ${policy.reason}`} (${policyFilePath(session.projectRoot)})`;
  return {
    merged: mergePermissions(
      DEFAULT_TABLE,
      live.op.permissions,
      policy.status === "approved" ? policy.permissions : undefined,
    ),
    policyNote: `${policyNote}; global ${userConfigPath()}`,
  };
}

export function formatPermissions(merged: MergedPermissions, sessionMode: string, policyNote: string, all: boolean): string {
  const lines = [`Effective permissions (session mode: ${sessionMode}; ${policyNote}):`];
  for (const mode of PERM_MODES) {
    if (!all && mode !== sessionMode) continue;
    const cells = PERM_CATEGORIES.map((cat) => {
      const src = merged.source[mode][cat];
      return `${cat}=${merged.table[mode][cat]}${src === "default" ? "" : ` (${src})`}`;
    });
    lines.push(`${mode === sessionMode ? "*" : " "}${mode}: ${cells.join(" ")}`);
  }
  return lines.join("\n");
}

export function runPermissions(deps: SessionDeps, sessionId: string, all: boolean): string {
  const session = requireSession(deps, sessionId);
  const { merged, policyNote } = resolveSessionPermissions(deps, sessionId);
  return formatPermissions(merged, session.mode, policyNote, all);
}
