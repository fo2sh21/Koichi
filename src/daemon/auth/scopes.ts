import { REGISTRY } from "../../protocol/registry.ts";
import type { Scope } from "../../protocol/common.ts";

export const METHOD_SCOPES: Record<string, Scope | null> = {
  "initialize": null,
  "authenticate": null,
  "sessions.create": "operate",
  "sessions.list": "read",
  "sessions.get": "read",
  "sessions.rename": "operate",
  "sessions.archive": "operate",
  "sessions.unarchive": "operate",
  "sessions.delete": "operate",
  "sessions.search": "read",
  "sessions.export": "read",
  "sessions.subscribe": "read",
  "sessions.unsubscribe": "read",
  "sessions.setMode": "operate",
  "sessions.setModel": "operate",
  "session.read": "read",
  "prompt": "operate",
  "turn.interrupt": "operate",
  "turn.steer": "operate",
  "turn.btw": "operate",
  "turn.undo": "operate",
  "turn.redo": "operate",
  "turn.editLast": "operate",
  "approvals.respond": "approve",
  "askUser.respond": "approve",
  "commands.list": "read",
  "models.list": "read",
  "context.get": "read",
  "status.get": "read",
  "usage.get": "read",
  "files.list": "read",
  "files.read": "read",
  "files.write": "operate",
  "files.complete": "read",
  "diff.get": "read",
  "rewind.list": "read",
  "rewind.apply": "operate",
  "runs.start": "operate",
  "runs.list": "read",
  "runs.cancel": "operate",
  "project.init": "operate",
  "permissions.list": "read",
  "permissions.revoke": "approve",
  "folders.add": "admin",
  "clients.list": "admin",
  "clients.add": "admin",
  "clients.revoke": "admin",
  "clients.rename": "admin",
};

export function requiredScope(method: string): Scope | null | undefined {
  if (!(method in REGISTRY)) return undefined;
  if (!(method in METHOD_SCOPES)) return undefined;
  return METHOD_SCOPES[method];
}
