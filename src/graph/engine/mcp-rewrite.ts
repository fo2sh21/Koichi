import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet } from "../../mcp/types.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import type { ModelToolProposal } from "../nodes.ts";

export function rewriteMcpProposal(
  proposal: ModelToolProposal,
  mcp: McpSet | undefined,
  registry: ToolRegistry,
): ModelToolProposal {
  if (!mcp) return proposal;
  if (proposal.tool === MCP_CALL_TOOL) {
    const rewritten = mcp.rewrite(proposal.args);
    if (!rewritten.ok) return proposal;
    if (
      rewritten.tool === MCP_CALL_TOOL ||
      rewritten.tool === MCP_SEARCH_TOOL ||
      (registry.tools.has(rewritten.tool) && registry.tools.get(rewritten.tool)?.mcp === undefined)
    ) {
      return proposal;
    }
    return {
      tool: rewritten.tool,
      args: rewritten.args,
      ...(proposal.toolCallId !== undefined ? { toolCallId: proposal.toolCallId } : {}),
    };
  }
  if (
    proposal.tool !== MCP_SEARCH_TOOL &&
    (!registry.tools.has(proposal.tool) || registry.tools.get(proposal.tool)?.mcp !== undefined) &&
    mcp.lookup(proposal.tool) !== undefined
  ) {
    const rewritten = mcp.rewrite({ tool: proposal.tool, arguments: proposal.args });
    if (!rewritten.ok || rewritten.tool !== proposal.tool) return proposal;
    return {
      tool: rewritten.tool,
      args: rewritten.args,
      ...(proposal.toolCallId !== undefined ? { toolCallId: proposal.toolCallId } : {}),
    };
  }
  return proposal;
}
