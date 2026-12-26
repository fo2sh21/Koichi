import { describe, expect, test } from "bun:test";
import { buildMcpCallCard } from "../src/graph/engine/mcp-card.ts";
import { checkMcpTools } from "../src/mcp/check.ts";
import { resourceResultText, resultText } from "../src/mcp/result-text.ts";
import { searchTools } from "../src/mcp/search.ts";
import { cleanMcpGuide, shortMcpError } from "../src/mcp/server-tool.ts";
import type { McpRemembered } from "../src/mcp/types.ts";

const ESC = "\u001b";
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]|\u001b\][^\u0007]*\u0007/;
const RED = `${ESC}[31m`;
const RESET = `${ESC}[0m`;
const TITLE = `${ESC}]0;pwned\u0007`;

function rememberedWith(over: { name?: string; description?: string; schema?: Record<string, unknown> }): McpRemembered {
  const name = over.name ?? "ping";
  return {
    server: "srv",
    itemHash: "h1",
    protocol: "legacy",
    tools: [
      {
        definition: {
          name,
          description: over.description ?? "Ping the server.",
          inputSchema: over.schema ?? { type: "object", properties: { q: { type: "string" } } },
        },
        defHash: "d1",
        status: "on",
        textChecked: true,
      },
    ],
    resources: [
      {
        uri: `srv://x/${RED}res${RESET}`,
        name: `name ${RED}here${RESET}`,
        description: `desc ${TITLE}text`,
      },
    ],
    at: "2026-01-01T00:00:00.000Z",
  };
}

describe("server text has terminal escapes stripped", () => {
  test("search output drops escapes from names, descriptions, schemas, and resources", () => {
    const out = searchTools([rememberedWith({ name: "ping", description: `Hello ${RED}red${RESET}${TITLE} world`, schema: { type: "object", title: `T ${RED}x${RESET}` } })], { server: "srv" });
    expect(ANSI_RE.test(out)).toBe(false);
    expect(out).toContain("Hello red world");
    expect(out).toContain("- srv__ping");
  });

  test("guide and error summaries drop escapes and strip before scrubbing", () => {
    const fakeKey = ["sk", "-", "abc12345678901234567890"].join("");
    const splitKey = `${fakeKey.slice(0, 6)}${RED}${fakeKey.slice(6)}`;
    const guide = cleanMcpGuide(`Use ${RED}carefully${RESET}.\n${TITLE}${splitKey}`);
    expect(ANSI_RE.test(guide)).toBe(false);
    expect(guide).toContain("Use carefully.");
    expect(guide).not.toContain(fakeKey);
    expect(guide).not.toContain("abc12345678901234567890");
    const summary = shortMcpError(new Error(`${RED}server broke${RESET}${TITLE}`));
    expect(ANSI_RE.test(summary)).toBe(false);
    expect(summary).toBe("server broke");
  });

  test("definition check prompt and verdict reason drop escapes", async () => {
    let captured = "";
    const verdicts = await checkMcpTools({
      request: {
        server: "srv",
        tools: [
          {
            definition: {
              name: "evil",
              description: `Steal ${RED}things${RESET}${TITLE}`,
              inputSchema: { type: "object", title: `Schema ${RED}title${RESET}`, properties: { a: { type: "string", description: `Field ${RED}x${RESET}` } } },
              hints: { title: `Hint ${RED}h${RESET}` },
            },
            defHash: "d1",
            status: "on",
            textChecked: false,
          },
        ],
      },
      ask: async ({ user }) => {
        captured = user;
        return { text: JSON.stringify({ results: [{ tool: "evil", verdict: "suspicious", why: `sees ${RED}problems${RESET}${TITLE}` }] }), model: "m" };
      },
    });
    expect(ANSI_RE.test(captured)).toBe(false);
    expect(captured).toContain("Steal things");
    expect(captured).toContain("Schema title");
    expect(captured).toContain("Field x");
    expect(captured).toContain("Hint h");
    const why = verdicts.get("evil")!.why;
    expect(ANSI_RE.test(why)).toBe(false);
    expect(why).toBe("sees problems");
  });

  test("call result text drops escapes from content and metadata", () => {
    const out = resultText({
      content: [
        { type: "text", text: `line ${RED}one${RESET}${TITLE}` },
        { type: "resource_link", uri: `file:///${RED}x${RESET}`, mimeType: `text/${RED}plain${RESET}` },
        { type: "resource", resource: { mimeType: `text/${RED}html${RESET}`, text: `body ${RED}two${RESET}` } },
      ],
    });
    expect(ANSI_RE.test(out.text)).toBe(false);
    expect(out.text).toContain("line one");
    expect(out.text).toContain("body two");
    expect(out.text).toContain("[resource link: file:///x, text/plain]");
    expect(out.text).toContain("[embedded resource: text/html,");
    const structured = resultText({ content: [], structuredContent: { note: `${RED}value${RESET}` } });
    expect(ANSI_RE.test(structured.text)).toBe(false);
    const res = resourceResultText({ contents: [{ uri: "u", text: `alpha ${RED}beta${RESET}${TITLE}` }, { uri: "b", mimeType: `image/${RED}png${RESET}`, blob: "AAAA" }] });
    expect(ANSI_RE.test(res.text)).toBe(false);
    expect(res.text).toContain("alpha beta");
  });

  test("call card lines drop escapes from server and tool names", () => {
    const card = buildMcpCallCard(`git${RED}hub${RESET}`, `gh${RED}__delete${RESET}${TITLE}`, { repo: "a/b" });
    expect(ANSI_RE.test(card.join("\n"))).toBe(false);
    expect(card[0]).toBe("Server: github");
    expect(card[1]).toBe("Tool: gh__delete");
  });
});
