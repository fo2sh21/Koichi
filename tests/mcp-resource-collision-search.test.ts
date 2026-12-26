import { describe, expect, test } from "bun:test";
import { searchTools } from "../src/mcp/search.ts";
import type { McpRemembered } from "../src/mcp/types.ts";

function remembered(toolNames: string[]): McpRemembered {
  return {
    server: "srv",
    itemHash: "a".repeat(64),
    protocol: "legacy",
    at: "2026-01-01T00:00:00.000Z",
    tools: toolNames.map((name) => ({
      definition: { name, description: `The ${name} tool.`, inputSchema: { type: "object", properties: { target: { type: "string" } } } },
      defHash: "b".repeat(64),
      status: "on",
      textChecked: true,
    })),
    resources: [{ uri: "file:///doc", name: "doc" }],
  };
}

describe("mcp_search and resource collisions", () => {
  test("a server tool named resource hides its resources from search listings", () => {
    const out = searchTools([remembered(["resource"])], { server: "srv" });
    expect(out).toContain("- srv__resource");
    expect(out).not.toContain("file:///doc");
    expect(out).not.toContain("read with srv__resource");
    expect(out).not.toContain("Matching resources:");
  });

  test("ordinary servers still list their resources as readable", () => {
    const out = searchTools([remembered(["other"])], { server: "srv" });
    expect(out).toContain("Matching resources:");
    expect(out).toContain("file:///doc");
    expect(out).toContain('read with srv__resource {"uri": "file:///doc"}');
  });
});
