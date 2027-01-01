import type { DaemonConnection } from "./daemon.ts";

export const SETTINGS_ACTIONS = [
  "folders.add",
  "outside.list",
  "outside.approve",
  "outside.remove",
  "sessions.setMode",
  "sessions.setModel",
  "models.list",
  "skills.list",
  "skills.set",
  "skills.accept",
  "skills.pick",
  "permissions.revoke",
  "ledger.list",
  "ledger.remove",
  "ledger.confirm",
] as const;

export type SettingsAction = (typeof SETTINGS_ACTIONS)[number];

export interface SettingsInput {
  action: SettingsAction;
  sessionId?: string;
  path?: string;
  projectRoot?: string;
  kind?: "hook" | "mcp-server" | "skill" | "guide" | "language-server";
  name?: string;
  hash?: string;
  mode?: "plan" | "build" | "smart" | "auto";
  confirm?: boolean;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  use?: "automatic" | "manual" | "off";
  pinned?: boolean;
  layer?: "user" | "project";
  winner?: { name: string; layer?: "user" | "project"; hash?: string };
  loser?: { name: string; layer?: "user" | "project"; hash?: string };
  grantEventId?: string;
  id?: string;
}

export interface SettingsOutput {
  action: SettingsAction;
  result: unknown;
}

function need<T>(value: T | undefined, action: string, field: string): T {
  if (value === undefined) throw new Error(`settings ${action} needs ${field}`);
  return value;
}

function settingsParams(input: SettingsInput): { method: SettingsAction; params: Record<string, unknown> } {
  const action = input.action;
  switch (action) {
    case "folders.add":
      return { method: action, params: { sessionId: need(input.sessionId, action, "sessionId"), path: need(input.path, action, "path") } };
    case "outside.list":
      return { method: action, params: { projectRoot: need(input.projectRoot, action, "projectRoot") } };
    case "outside.approve":
      return {
        method: action,
        params: {
          projectRoot: need(input.projectRoot, action, "projectRoot"),
          kind: need(input.kind, action, "kind"),
          name: need(input.name, action, "name"),
          hash: need(input.hash, action, "hash"),
        },
      };
    case "outside.remove":
      return { method: action, params: { kind: need(input.kind, action, "kind"), name: need(input.name, action, "name") } };
    case "sessions.setMode":
      return {
        method: action,
        params: {
          sessionId: need(input.sessionId, action, "sessionId"),
          mode: need(input.mode, action, "mode"),
          ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
        },
      };
    case "sessions.setModel":
      return {
        method: action,
        params: {
          sessionId: need(input.sessionId, action, "sessionId"),
          model: need(input.model, action, "model"),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
        },
      };
    case "models.list":
      return { method: action, params: { ...(input.projectRoot !== undefined ? { projectRoot: input.projectRoot } : {}) } };
    case "skills.list":
      return {
        method: action,
        params: {
          projectRoot: need(input.projectRoot, action, "projectRoot"),
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        },
      };
    case "skills.set":
      if (input.use === undefined && input.pinned === undefined) {
        throw new Error("settings skills.set needs use or pinned");
      }
      return {
        method: action,
        params: {
          projectRoot: need(input.projectRoot, action, "projectRoot"),
          name: need(input.name, action, "name"),
          layer: need(input.layer, action, "layer"),
          ...(input.use !== undefined ? { use: input.use } : {}),
          ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        },
      };
    case "skills.accept":
      return {
        method: action,
        params: {
          projectRoot: need(input.projectRoot, action, "projectRoot"),
          name: need(input.name, action, "name"),
          hash: need(input.hash, action, "hash"),
        },
      };
    case "skills.pick":
      return {
        method: action,
        params: {
          projectRoot: need(input.projectRoot, action, "projectRoot"),
          winner: need(input.winner, action, "winner"),
          loser: need(input.loser, action, "loser"),
        },
      };
    case "permissions.revoke":
      return {
        method: action,
        params: {
          sessionId: need(input.sessionId, action, "sessionId"),
          grantEventId: need(input.grantEventId, action, "grantEventId"),
        },
      };
    case "ledger.list":
      return { method: action, params: { sessionId: need(input.sessionId, action, "sessionId") } };
    case "ledger.remove":
      return {
        method: action,
        params: { sessionId: need(input.sessionId, action, "sessionId"), id: need(input.id, action, "id") },
      };
    case "ledger.confirm":
      return {
        method: action,
        params: { sessionId: need(input.sessionId, action, "sessionId"), id: need(input.id, action, "id") },
      };
  }
}

export async function runSettings(connection: DaemonConnection, input: SettingsInput): Promise<SettingsOutput> {
  const { method, params } = settingsParams(input);
  const result = await connection.request<unknown>(method, params);
  return { action: input.action, result };
}
