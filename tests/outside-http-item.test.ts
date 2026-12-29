import { describe, expect, test } from "bun:test";
import { OutsideItemError, outsideItem } from "../src/outside/item.ts";

function item(raw: unknown, name = "remote") {
  return outsideItem("mcp-server", name, raw, { layer: "user", definedIn: "config.json" });
}

function refusal(raw: unknown, name = "remote"): string {
  try {
    item(raw, name);
  } catch (error) {
    expect(error).toBeInstanceOf(OutsideItemError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("outside items with an address", () => {
  test("accepts https anywhere and plain http only on loopback", () => {
    expect(item({ url: "https://example.test/mcp?mode=full" }).run).toEqual({
      type: "http",
      url: "https://example.test/mcp?mode=full",
    });
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(item({ url: `http://${host}:8080/mcp` }).run).toEqual({
        type: "http",
        url: `http://${host}:8080/mcp`,
      });
    }
  });

  test("refuses bad addresses with a plain line naming the server, without echoing the address", () => {
    const marker = ["query", "private", "44332211"].join("-");
    const cases: Array<[unknown, string]> = [
      [{ url: `http://example.test/mcp?q=${marker}` }, "http on localhost"],
      [{ url: `https://user:${marker}@example.test/mcp` }, "user name or password"],
      [{ url: `https://example.test/mcp?q=\${${marker}}` }, "written out in full"],
      [{ url: `https://example.test/mcp\n?q=${marker}` }, "one line"],
      [{ url: `not an address ${marker}` }, "not a valid address"],
      [{ url: 5 }, "url must be text"],
    ];
    for (const [raw, expected] of cases) {
      const message = refusal(raw, "docs-feed");
      expect(message).toContain("docs-feed");
      expect(message).toContain(expected);
      expect(message).not.toContain(marker);
    }
  });

  test("accepts normal header values, templates and Cookie", () => {
    const built = item({
      url: "https://example.test/mcp",
      headers: {
        Authorization: "Bearer ${MY_KEY}",
        Cookie: "session=plain-value",
        "X-Mode": "full",
      },
    });
    expect(built.headers).toEqual({
      Authorization: "Bearer ${MY_KEY}",
      Cookie: "session=plain-value",
      "X-Mode": "full",
    });
  });

  test("limits headers to 50 entries and 8 KB per value", () => {
    const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`X-H${i}`, "v"]));
    expect(Object.keys(item({ url: "https://example.test/mcp", headers: many(50) }).headers)).toHaveLength(50);
    expect(refusal({ url: "https://example.test/mcp", headers: many(51) })).toContain("at most 50");

    const max = "a".repeat(8 * 1024);
    expect(item({ url: "https://example.test/mcp", headers: { "X-Big": max } }).headers["X-Big"]).toBe(max);
    const message = refusal({ url: "https://example.test/mcp", headers: { "X-Big": `${max}b` } });
    expect(message).toContain("X-Big");
    expect(message).toContain("8 KB");
    expect(message).not.toContain(max);
    const multibyte = "é".repeat(4097);
    expect(refusal({ url: "https://example.test/mcp", headers: { "X-Big": multibyte } })).toContain("8 KB");
    expect(refusal({ url: "https://example.test/mcp", headers: { [`X-${"a".repeat(8 * 1024)}`]: "v" } })).toContain("8 KB");
  });

  test("refuses reserved header names in any case and duplicate names that differ only in case", () => {
    for (const name of ["Host", "content-length", "Connection", "Transfer-Encoding", "mcp-session-id", "MCP-Protocol-Version"]) {
      const message = refusal({ url: "https://example.test/mcp", headers: { [name]: "x" } });
      expect(message).toContain(name);
      expect(message).toContain("set by Koichi");
    }
    expect(refusal({ url: "https://example.test/mcp", headers: { "X-Key": "one", "x-key": "two" } })).toContain("twice");
    expect(item({ url: "https://example.test/mcp", headers: { "X-One": "1", "X-Two": "2" } }).headers).toEqual({ "X-One": "1", "X-Two": "2" });
  });

  test("refuses control characters and line breaks in header names and values without echoing values", () => {
    const marker = ["header", "private", "99887766"].join("-");
    for (const bad of [`${marker}\r\nInjected: yes`, `${marker}\tvalue`, `${marker}\u0000`, `${marker}\u007f`, `${marker}\u2028x`]) {
      const message = refusal({ url: "https://example.test/mcp", headers: { "X-Value": bad } });
      expect(message).toContain("X-Value");
      expect(message).not.toContain(marker);
    }
    for (const name of ["Bad\r\nName", "Bad Name", "Bad:Name"]) {
      expect(refusal({ url: "https://example.test/mcp", headers: { [name]: marker } })).toContain("bad name");
    }
  });

  test("a bad header name is not echoed in the refusal and a normal header still loads", () => {
    const marker = ["pasted", "private", "77889900"].join("-");
    for (const name of [`${marker} value`, `${marker}:name`, `${marker}\tvalue`]) {
      const message = refusal({ url: "https://example.test/mcp", headers: { [name]: "x" } });
      expect(message).toContain("header has a bad name");
      expect(message).not.toContain(marker);
    }
    expect(item({ url: "https://example.test/mcp", headers: { "X-Good-Name": "allowed" } }).headers).toEqual({ "X-Good-Name": "allowed" });
  });
});
