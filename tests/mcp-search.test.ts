import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SEARCH_CHARS, MAX_SEARCH_DESCRIPTION, searchTools } from "../src/mcp/search.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import type { McpListing, McpRemembered } from "../src/mcp/types.ts";

function remembered(): McpRemembered {
  const dir = mkdtempSync(join(tmpdir(), "koichi-mcpsearch-"));
  const listing: McpListing = {
    protocol: "2026-07-28",
    tools: [
      {
        name: "createIssue",
        description: "Open a GitHub issue",
        inputSchema: {
          type: "object",
          properties: { repo_name: { type: "string" }, labels: { type: "array", items: { type: "string" } } },
          required: ["repo_name"],
        },
      },
      { name: "list_repos", description: "List repositories", inputSchema: { type: "object", properties: {} } },
    ],
    resources: [{ uri: "github://issues/{id}", name: "Issue", description: "One issue", template: true }],
  };
  return openDefinitionStore(dir).remember("github", "hash-1", listing);
}

describe("mcp searchTools", () => {
  test("empty query returns no tools, and unknown query names servers", () => {
    const list = [remembered()];
    expect(searchTools(list)).toContain("No tools matched");
    expect(searchTools(list, { query: "zzzz" })).toContain("Servers: github");
    expect(searchTools([], { query: "issue" })).toContain("No servers");
  });

  test("matches camelCase, snake_case, plurals and params, and shows details for on tools", () => {
    const list = [remembered()];
    const camel = searchTools(list, { query: "issue" });
    expect(camel).toContain("github__createIssue");
    expect(camel).toContain("Open a GitHub issue");
    expect(camel).toContain("repo_name");
    expect(camel).toContain("untrusted");
    const snake = searchTools(list, { query: "repo name" });
    expect(snake).toContain("github__createIssue");
    const plural = searchTools(list, { query: "repositories" });
    expect(plural).toContain("github__list_repos");
  });

  test("names off tools and their reason without showing their details", () => {
    const base = remembered();
    const off: McpRemembered = {
      ...base,
      tools: [
        {
          definition: { name: "delete_thing", description: "UNIQUE_OFF_DETAIL", inputSchema: { type: "object", properties: {} } },
          defHash: "h-off",
          status: "off",
          reason: "turned off by the user",
          textChecked: false,
        },
      ],
      resources: [],
    };
    const out = searchTools([off], { query: "delete" });
    expect(out).toContain("github__delete_thing");
    expect(out).toContain("off: turned off by the user");
    expect(out).not.toContain("UNIQUE_OFF_DETAIL");
    expect(out).not.toContain("Input schema");
    const unchecked = { ...off, tools: [{ ...off.tools[0]!, status: "unchecked" as const, reason: "changed since it was last checked" }] };
    const second = searchTools([unchecked], { query: "delete" });
    expect(second).toContain("unchecked: changed since it was last checked");
    expect(second).not.toContain("UNIQUE_OFF_DETAIL");
  });

  test("returns matching resources with a read command", () => {
    const out = searchTools([remembered()], { query: "issues" });
    expect(out).toContain("github://issues/{id}");
    expect(out).toContain('github__resource {"uri":');
    expect(out).toContain("(template)");
  });

  test("prints schemas as compact JSON", () => {
    const out = searchTools([remembered()], { query: "createIssue" });
    expect(out).toContain('{"type":"object","properties":{"repo_name":{"type":"string"}');
    expect(out).not.toContain('{\n  "type"');
  });

  test("rare query words outweigh terms every tool shares", () => {
    const base = remembered();
    const many: McpRemembered = {
      ...base,
      tools: [
        ...Array.from({ length: 40 }, (_, i) => ({
          definition: { name: `other_tool_${i}`, description: "Does a thing to help", inputSchema: { type: "object", properties: {} } },
          defHash: `other-${i}`,
          status: "on" as const,
          textChecked: false,
        })),
        {
          definition: {
            name: "add_issue_comment",
            description: "Add a comment to an issue",
            inputSchema: { type: "object", properties: {} },
          },
          defHash: "target",
          status: "on" as const,
          textChecked: false,
        },
      ],
      resources: [],
    };
    const query = "add a comment to an issue";
    const first = searchTools([many], { query });
    const second = searchTools([many], { query });
    expect(first).toBe(second);
    const targetAt = first.indexOf("github__add_issue_comment");
    const otherAt = first.indexOf("github__other_tool_0");
    expect(targetAt).toBeGreaterThan(-1);
    expect(targetAt).toBeLessThan(otherAt);
  });

  test("cuts long descriptions, schemas and total output", () => {
    const base = remembered();
    const huge: McpRemembered = {
      ...base,
      tools: Array.from({ length: 12 }, (_, i) => ({
        definition: {
          name: `tool_${i}`,
          description: "d".repeat(MAX_SEARCH_DESCRIPTION * 2),
          inputSchema: { type: "object", description: "s".repeat(5000), properties: {} },
        },
        defHash: `h${i}`,
        status: "on" as const,
        textChecked: false,
      })),
    };
    const out = searchTools([huge], { query: "tool", limit: 12 });
    expect(out.length).toBeLessThanOrEqual(MAX_SEARCH_CHARS);
    expect(out).toContain("(cut)");
    expect(out).toContain("cut at 12,000 characters");
    const single = searchTools([{ ...huge, tools: [huge.tools[0]!] }], { query: "tool" });
    expect(single).toContain("…(cut)");
    expect(single).not.toContain("d".repeat(MAX_SEARCH_DESCRIPTION + 1));
  });
});
