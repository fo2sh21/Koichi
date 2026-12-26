import { describe, expect, test } from "bun:test";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { requestToolTool } from "../src/tools/request_tool.ts";

describe("request_tool does not claim MCP bridge tools exist before any server is configured", () => {
  test("without servers, mcp_search and mcp_call are not reported as existing tools", () => {
    const catalog = defaultCatalog();
    for (const capability of ["mcp_search", "mcp_call"]) {
      const res = requestToolTool.run(
        { capability, reason: "need MCP tools" },
        { projectRoot: ".", knownTools: [...catalog.knownTools], allowedTools: [...catalog.base.tools.keys()] } as never,
      ) as { exists?: boolean; available?: boolean; message?: string };
      expect(res.available).toBe(false);
      expect(res.exists).toBeUndefined();
      expect(res.message).toContain("No tool provides this capability");
      expect(res.message).not.toContain("exists but is not allowed");
    }
  });

  test("when the run registry includes the bridge tools, request_tool still reports them as existing", () => {
    const catalog = defaultCatalog();
    const res = requestToolTool.run(
      { capability: "mcp_search", reason: "need MCP tools" },
      { projectRoot: ".", knownTools: ["mcp_search", "mcp_call", ...catalog.base.tools.keys()], allowedTools: [...catalog.base.tools.keys()] } as never,
    ) as { exists?: boolean; tool?: string };
    expect(res.exists).toBe(true);
    expect(res.tool).toBe("mcp_search");
  });
});
