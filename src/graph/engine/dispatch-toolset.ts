import { unknownToolsetReason } from "../../tools/request_toolset.ts";
import { knownToolsets, TOOLSETS } from "../../tools/toolsets.ts";
import type { RunContext } from "./run-context.ts";

export const REQUEST_TOOLSET_TOOL = "request_toolset";

export function toolsetRequestError(rc: RunContext, toolName: string, args: unknown): string | null {
  if (toolName !== REQUEST_TOOLSET_TOOL) return null;
  const name = (args as { name?: unknown } | null)?.name;
  const unknown = unknownToolsetReason(name);
  if (unknown !== null || typeof name !== "string") return unknown;
  if (rc.activeToolsets.includes(name)) {
    return `toolset "${name}" is already active (known toolsets: ${knownToolsets().join(", ")})`;
  }
  if (rc.pendingToolsets.includes(name)) {
    return `toolset "${name}" is already requested (known toolsets: ${knownToolsets().join(", ")})`;
  }
  return null;
}

export function applyToolsetResult(rc: RunContext, toolName: string, args: unknown): void {
  if (toolName !== REQUEST_TOOLSET_TOOL) return;
  const name = (args as { name?: unknown } | null)?.name;
  if (typeof name !== "string" || !Object.hasOwn(TOOLSETS, name)) return;
  if (rc.activeToolsets.includes(name) || rc.pendingToolsets.includes(name)) return;
  rc.pendingToolsets.push(name);
}
