import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet } from "../../mcp/types.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import type { ModelToolProposal } from "../nodes.ts";

export function rewriteMcpProposal(
  proposal: ModelToolProposal,
  mcp: McpSet | undefined,
  registry: ToolRegistry,
): ModelToolProposal {
  if (!mcp || proposal.tool !== MCP_CALL_TOOL) return proposal;
  const rewritten = mcp.rewrite(proposal.args);
  if (!rewritten.ok) return proposal;
  if (
    rewritten.tool === MCP_CALL_TOOL ||
    rewritten.tool === MCP_SEARCH_TOOL ||
    registry.tools.has(rewritten.tool)
  ) {
    return proposal;
  }
  return {
    tool: rewritten.tool,
    args: rewritten.args,
    ...(proposal.toolCallId !== undefined ? { toolCallId: proposal.toolCallId } : {}),
  };
}
