import type { McpCallContext } from "./types.ts";

const cannotAsk = new WeakSet<McpCallContext>();

export function markMcpCallCannotAsk(ctx: McpCallContext): McpCallContext {
  cannotAsk.add(ctx);
  return ctx;
}

export function mcpCallMayAsk(ctx: McpCallContext): boolean {
  return ctx.mayStart && !cannotAsk.has(ctx);
}
