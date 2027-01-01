import { effectiveCodeGraph, type EffectiveCodeGraph } from "../config/code-graph-config.ts";
import { isFolderTrusted } from "../config/folder-trust.ts";
import { loadOperatorConfig } from "../config/trust.ts";
import { userConfigPathForState } from "../core/user-config-path.ts";
import {
  after,
  before,
  filesChanged,
  onLanguageServerEvent,
  status,
  stopServer,
  stopServersByName,
  touch,
  type LspFailedEvent,
} from "../index/lsp/manager.ts";
import { canonicalRoot } from "../index/lsp/protocol.ts";
import { isTypeScriptRow, offerProjectTypeScript } from "../index/lsp/project-typescript.ts";
import { isRowEnabled, LSP_SERVERS, serverConfigOf } from "../index/lsp/registry.ts";
import { resolveServer, type ResolvedServerOk } from "../index/lsp/resolve.ts";
import { outsideItem, type OutsideItem } from "../outside/item.ts";

export interface LspManagerHandle {
  readonly touch: typeof touch;
  readonly before: typeof before;
  readonly after: typeof after;
  readonly filesChanged: typeof filesChanged;
  readonly stopServer: typeof stopServer;
  readonly stopServersByName: typeof stopServersByName;
  readonly status: typeof status;
  readonly onEvent: typeof onLanguageServerEvent;
}

export interface EngineLsp {
  readonly config: EffectiveCodeGraph["lsp"];
  readonly trustedFolder: boolean;
  readonly definedIn: string;
  readonly env?: Record<string, string | undefined>;
  readonly manager: LspManagerHandle;
}

export interface OpenEngineLspOptions {
  readonly stateDir: string;
  readonly projectRoot: string;
  readonly codeGraph?: EffectiveCodeGraph;
  readonly userPath?: string;
  readonly env?: Record<string, string | undefined>;
  readonly manager?: LspManagerHandle;
  readonly onWarning?: (message: string) => void;
}

const DEFAULT_MANAGER_HANDLE: LspManagerHandle = {
  touch,
  before,
  after,
  filesChanged,
  stopServer,
  stopServersByName,
  status,
  onEvent: onLanguageServerEvent,
};

export function defaultLspManagerHandle(): LspManagerHandle {
  return DEFAULT_MANAGER_HANDLE;
}

export function languageServerOutsideItem(
  name: string,
  projectRoot: string,
  resolved: ResolvedServerOk,
  definedIn: string,
): OutsideItem {
  const rootReal = canonicalRoot(projectRoot);
  return outsideItem(
    "language-server",
    name,
    {
      command: resolved.program,
      args: [...resolved.args],
      root: rootReal,
      program: resolved.program,
      arguments: [...resolved.args],
      ...(resolved.fromProject === true ? { fromProject: true } : {}),
    },
    { layer: "user", definedIn },
  );
}

export function lspOutsideItemsForProject(
  stateDir: string,
  projectRoot: string,
  opts?: { userPath?: string; env?: Record<string, string | undefined> },
): OutsideItem[] {
  try {
    const userPath = opts?.userPath ?? userConfigPathForState(stateDir);
    const definedIn = userPath;
    const loaded = loadOperatorConfig({ stateDir, projectRoot, userPath });
    const lsp = effectiveCodeGraph(loaded.config.codeGraph, loaded.config.codeMode).lsp;
    if (!lsp.enabled) return [];
    const rootReal = canonicalRoot(projectRoot);
    const env = opts?.env ?? process.env;
    const ctx = { projectRoot: rootReal, env };
    const resolvedRows = new Map<string, ResolvedServerOk>();
    let anyTypeScript = false;
    for (const row of LSP_SERVERS) {
      if (!isRowEnabled(row, lsp)) continue;
      const command = serverConfigOf(lsp, row.name)?.command;
      const resolved = resolveServer(row, command === undefined ? ctx : { ...ctx, command });
      if (!resolved.ok) continue;
      resolvedRows.set(row.name, resolved);
      if (isTypeScriptRow(row)) anyTypeScript = true;
    }
    const offered = offerProjectTypeScript(lsp, anyTypeScript, ctx);
    const items: OutsideItem[] = [];
    for (const row of LSP_SERVERS) {
      const resolved = resolvedRows.get(row.name);
      if (resolved !== undefined) {
        items.push(languageServerOutsideItem(row.name, rootReal, resolved, definedIn));
        continue;
      }
      if (offered !== null && offered.row.name === row.name) {
        items.push(languageServerOutsideItem(row.name, rootReal, offered.server, definedIn));
      }
    }
    return items;
  } catch {
    return [];
  }
}

export function openEngineLspForProject(opts: OpenEngineLspOptions): EngineLsp | undefined {
  const userPath = opts.userPath ?? userConfigPathForState(opts.stateDir);
  const definedIn = userPath;
  const trustedFolder = isFolderTrusted(opts.stateDir, opts.projectRoot);
  let lsp: EffectiveCodeGraph["lsp"];
  if (opts.codeGraph !== undefined) {
    lsp = opts.codeGraph.lsp;
  } else {
    try {
      const loaded = loadOperatorConfig({ stateDir: opts.stateDir, projectRoot: opts.projectRoot, userPath });
      for (const warning of loaded.warnings) {
        if (warning.includes("codeGraph.lsp")) {
          try {
            opts.onWarning?.(warning);
          } catch {}
        }
      }
      lsp = effectiveCodeGraph(loaded.config.codeGraph, loaded.config.codeMode).lsp;
    } catch {
      return undefined;
    }
  }
  return {
    config: lsp,
    trustedFolder,
    definedIn,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    manager: opts.manager ?? DEFAULT_MANAGER_HANDLE,
  };
}

export function formatLspFailedWarning(event: Pick<LspFailedEvent, "name" | "reason" | "restarts">): string {
  return `Language server ${event.name} failed after ${event.restarts} tries and is off for this session (${event.reason}).`;
}
