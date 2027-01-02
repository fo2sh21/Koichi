import { describe, expect, test } from "bun:test";
import { runMcpCall } from "../src/mcp/service-ops.ts";
import { McpConnectionLost, McpServerError, type McpListing } from "../src/mcp/types.ts";

function listing(over: Partial<McpListing> = {}): McpListing {
  return {
    protocol: "legacy",
    tools: [{ name: "act", description: "Act.", inputSchema: { type: "object" } }],
    resources: [{ uri: "doc://x", name: "Doc" }],
    ...over,
  };
}

function fakeStore(l: McpListing = listing(), textChecked = true) {
  return {
    remember: () => ({
      server: "web",
      itemHash: "h",
      protocol: l.protocol,
      tools: l.tools.map((definition) => ({
        definition,
        defHash: "d",
        status: "on",
        textChecked,
      })),
      resources: l.resources,
      at: "2026-01-01T00:00:00.000Z",
    }),
    setStatus: () => true,
    markTextChecked: () => true,
  };
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e;
  }
}

function callArgs(over: Record<string, unknown> = {}) {
  return {
    entries: new Map([["web", { item: { name: "web" } }]]) as never,
    exec: { server: "web", tool: "act", args: {}, defHash: "d", isResource: false } as never,
    ctx: { mayStart: true, sessionId: "s", projectRoot: ".", acceptClean: false } as never,
    ...over,
  };
}

describe("a server lost before an MCP call is sent is a plain failure", () => {
  test("a connection lost refreshing the tool list becomes a server error that says the call was not sent", async () => {
    let sent = 0;
    const client = {
      list: async () => {
        throw new McpConnectionLost("connection refused");
      },
      call: async () => {
        sent++;
        return { text: "", isError: false };
      },
    };
    const conn = { liveClientFor: () => null, ensureClient: async () => ({ client, itemHash: "h" }), setRemembered: (_s: string, _h: string, v: unknown) => v };
    const args = callArgs();
    const err = await failure(runMcpCall(args.entries, fakeStore() as never, conn as never, args.exec, args.ctx));
    expect(sent).toBe(0);
    expect(err).toBeInstanceOf(McpServerError);
    expect(err).not.toBeInstanceOf(McpConnectionLost);
    expect((err as Error).message).toContain("not sent");
  });

  test("a connection lost while connecting becomes a server error that says the call was not sent", async () => {
    let sent = 0;
    const conn = {
      liveClientFor: () => null,
      ensureClient: async () => {
        throw new McpConnectionLost("connect failed");
      },
    };
    const args = callArgs();
    const err = await failure(runMcpCall(args.entries, fakeStore() as never, conn as never, args.exec, args.ctx));
    expect(sent).toBe(0);
    expect(err).toBeInstanceOf(McpServerError);
    expect(err).not.toBeInstanceOf(McpConnectionLost);
    expect((err as Error).message).toContain("not sent");
  });

  test("a connection lost during the check before the call becomes a server error and sends nothing", async () => {
    let sent = 0;
    const client = {
      list: async () => listing(),
      call: async () => {
        sent++;
        return { text: "", isError: false };
      },
    };
    const conn = {
      liveClientFor: () => null,
      ensureClient: async () => ({ client, itemHash: "h" }),
      setRemembered: (_s: string, _h: string, v: unknown) => v,
      loadRemembered: () => undefined,
    };
    const args = callArgs();
    const ctx = {
      mayStart: true,
      sessionId: "s",
      projectRoot: ".",
      acceptClean: false,
      check: async () => {
        throw new McpConnectionLost("lost during check");
      },
    } as never;
    const err = await failure(runMcpCall(args.entries, fakeStore(listing(), false) as never, conn as never, args.exec, ctx));
    expect(sent).toBe(0);
    expect(err).toBeInstanceOf(McpServerError);
    expect(err).not.toBeInstanceOf(McpConnectionLost);
    expect((err as Error).message).toContain("not sent");
  });

  test("a connection lost by the call itself stays a connection lost result", async () => {
    let sent = 0;
    const client = {
      list: async () => listing(),
      call: async () => {
        sent++;
        throw new McpConnectionLost("lost after send");
      },
    };
    const conn = {
      liveClientFor: () => null,
      ensureClient: async () => ({ client, itemHash: "h" }),
      setRemembered: (_s: string, _h: string, v: unknown) => v,
    };
    const args = callArgs();
    const err = await failure(runMcpCall(args.entries, fakeStore() as never, conn as never, args.exec, args.ctx));
    expect(sent).toBe(1);
    expect(err).toBeInstanceOf(McpConnectionLost);
  });

  test("a connection lost by readResource stays a connection lost result", async () => {
    let reads = 0;
    const client = {
      list: async () => listing(),
      readResource: async () => {
        reads++;
        throw new McpConnectionLost("lost after resource request");
      },
      call: async () => ({ text: "", isError: false }),
    };
    const conn = {
      liveClientFor: () => null,
      ensureClient: async () => ({ client, itemHash: "h" }),
      setRemembered: (_s: string, _h: string, v: unknown) => v,
    };
    const args = callArgs();
    const exec = { server: "web", tool: "resource", args: { uri: "doc://x" }, defHash: "d", isResource: true } as never;
    const err = await failure(runMcpCall(args.entries, fakeStore() as never, conn as never, exec, args.ctx));
    expect(reads).toBe(1);
    expect(err).toBeInstanceOf(McpConnectionLost);
  });
});
