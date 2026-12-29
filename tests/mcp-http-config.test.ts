import { describe, expect, test } from "bun:test";
import { mcpServerAddress, parseMcpConfig } from "../src/config/mcp.ts";
import { inspectItem } from "../src/outside/inspect.ts";

function parse(servers: Record<string, unknown>, layer: "user" | "project" | "local" = "user", warnings: string[] = []) {
  return parseMcpConfig("config.json", { servers }, warnings, layer);
}

describe("MCP config servers with an address", () => {
  test("parses url servers with headers, with or without an http type", () => {
    const warnings: string[] = [];
    const parsed = parse(
      {
        plain: { url: "https://example.test/mcp?mode=full", headers: { Authorization: "Bearer ${MY_KEY}", Cookie: "a=1" } },
        typed: { type: "http", url: "http://127.0.0.1:9000/mcp" },
        newer: { type: "streamable-http", url: "http://localhost/mcp" },
      },
      "user",
      warnings,
    );
    expect(warnings).toEqual([]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["plain", "typed", "newer"]);
    const plain = parsed.servers[0]!;
    expect(plain.item.run).toEqual({ type: "http", url: "https://example.test/mcp?mode=full" });
    expect(plain.item.headers).toEqual({ Authorization: "Bearer ${MY_KEY}", Cookie: "a=1" });
    expect(plain.item.settings).toEqual({});
    expect(mcpServerAddress(plain)).toBe("https://example.test/mcp?mode=full");
    expect(mcpServerAddress(parsed.servers[1]!)).toBe("http://127.0.0.1:9000/mcp");
  });

  test("mcpServerAddress is undefined for a command server", () => {
    const parsed = parse({ local: { command: "node" } });
    expect(parsed.errors).toEqual([]);
    expect(mcpServerAddress(parsed.servers[0]!)).toBeUndefined();
  });

  test("a server has command or url, never both, and a bad one does not hide the others", () => {
    const parsed = parse({
      both: { command: "node", url: "https://example.test/mcp" },
      cmdheaders: { command: "node", headers: { "X-One": "1" } },
      urlEnv: { url: "https://example.test/mcp", env: { A: "1" } },
      urlArgs: { url: "https://example.test/mcp", args: ["x"] },
      argsOnly: { args: ["x"] },
      good: { url: "https://example.test/mcp" },
      local: { command: "node" },
    });
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["good", "local"]);
    expect(parsed.errors).toHaveLength(5);
    expect(parsed.errors[0]).toContain('mcp-server "both"');
    expect(parsed.errors[0]).toContain("either command or url");
    expect(parsed.errors[1]).toContain('mcp-server "cmdheaders"');
    expect(parsed.errors[1]).toContain("headers can only be used with a url");
    expect(parsed.errors[2]).toContain('mcp-server "urlEnv"');
    expect(parsed.errors[3]).toContain('mcp-server "urlArgs"');
    expect(parsed.errors[4]).toContain('mcp-server "argsOnly"');
  });

  test("type must fit the kind of server, and sse is refused with a plain reason", () => {
    const parsed = parse({
      stdiook: { command: "node", type: "stdio" },
      httpok: { url: "https://example.test/mcp", type: "http" },
      newerok: { url: "https://example.test/mcp", type: "streamable-http" },
      stdiourl: { url: "https://example.test/mcp", type: "stdio" },
      httpcommand: { command: "node", type: "http" },
      httpalone: { type: "http" },
      stdioalone: { type: "stdio" },
      otherurl: { url: "https://example.test/mcp", type: "websocket" },
      old: { url: "https://example.test/mcp", type: "sse" },
      oldalone: { type: "sse" },
    });
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["stdiook", "httpok", "newerok"]);
    expect(parsed.errors).toHaveLength(7);
    for (const error of parsed.errors.slice(0, 6)) expect(error).toMatch(/^mcp-server "/);
    const old = parsed.errors.find((e) => e.includes('mcp-server "old"'))!;
    expect(old).toContain("old SSE connection is not supported");
    expect(old).toContain("newer address");
    const oldalone = parsed.errors.find((e) => e.includes('mcp-server "oldalone"'))!;
    expect(oldalone).toContain("old SSE connection is not supported");
  });

  test("sse in any letter case gets the old-SSE refusal while normal types still load", () => {
    for (const value of ["SSE", "Sse", "sSe"]) {
      const parsed = parse({
        old: { url: "https://example.test/mcp", type: value },
        oldalone: { type: value },
      });
      expect(parsed.servers).toEqual([]);
      expect(parsed.errors).toHaveLength(2);
      for (const error of parsed.errors) expect(error).toContain("old SSE connection is not supported");
    }
    const good = parse({
      http: { url: "https://example.test/mcp", type: "http" },
      stdio: { command: "node", type: "stdio" },
    });
    expect(good.errors).toEqual([]);
    expect(good.servers.map((s) => s.item.name)).toEqual(["http", "stdio"]);
  });

  test("type is trimmed and compared without letter case", () => {
    const parsed = parse({
      padded: { url: "https://example.test/mcp", type: " sse " },
      upper: { url: "https://example.test/mcp", type: " SSE\t" },
      mixed: { url: "https://example.test/mcp", type: "HTTP" },
      spaced: { url: "https://example.test/mcp", type: " Streamable-HTTP " },
      paddedstdio: { command: "node", type: " STDIO " },
    });
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["mixed", "spaced", "paddedstdio"]);
    expect(parsed.errors).toHaveLength(2);
    for (const error of parsed.errors) expect(error).toContain("old SSE connection is not supported");
  });

  test("url refusals name the server and never echo the query string", () => {
    const marker = ["query", "private", "77665544"].join("-");
    const parsed = parse({
      plainhttp: { url: `http://example.test/mcp?q=${marker}` },
      credentials: { url: `https://user:${marker}@example.test/mcp` },
      placeholder: { url: `https://example.test/mcp?q=\${${marker}}` },
      good: { url: "https://example.test/mcp?q=ok" },
    });
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["good"]);
    expect(parsed.errors).toHaveLength(3);
    for (const error of parsed.errors) {
      expect(error).toContain("mcp-server");
      expect(error).not.toContain(marker);
    }
    expect(parsed.errors[0]).toContain('"plainhttp"');
    expect(parsed.errors[0]).toContain("https");
    expect(parsed.errors[1]).toContain('"credentials"');
    expect(parsed.errors[1]).toContain("user name or password");
    expect(parsed.errors[2]).toContain('"placeholder"');
    expect(parsed.errors[2]).toContain("full");
  });

  test("header refusals name the server and never echo header values", () => {
    const marker = ["header", "private", "66554433"].join("-");
    const parsed = parse({
      reserved: { url: "https://example.test/mcp", headers: { Host: marker } },
      control: { url: "https://example.test/mcp", headers: { "X-Value": `${marker}\r\nX: y` } },
      duplicate: { url: "https://example.test/mcp", headers: { "X-One": marker, "x-one": marker } },
      good: { url: "https://example.test/mcp", headers: { Cookie: "session=allowed", "X-Value": "plain" } },
    });
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["good"]);
    expect(parsed.errors).toHaveLength(3);
    for (const error of parsed.errors) {
      expect(error).toContain("mcp-server");
      expect(error).not.toContain(marker);
    }
    expect(parsed.errors[0]).toContain('"reserved"');
    expect(parsed.errors[1]).toContain('"control"');
    expect(parsed.errors[2]).toContain('"duplicate"');
  });

  test("disabled, purpose and layers work for url servers as for command servers", () => {
    expect(parse({ off: { url: "https://example.test/mcp", disabled: true } }).servers).toEqual([]);
    const user = parse({ remote: { url: "https://example.test/mcp", purpose: "  issues and PRs  " } });
    expect(user.servers[0]!.purpose).toBe("issues and PRs");
    const warnings: string[] = [];
    const project = parseMcpConfig(
      ".koichi/config.json",
      { servers: { remote: { url: "https://example.test/mcp", purpose: "from project" } } },
      warnings,
      "project",
    );
    expect(project.errors).toEqual([]);
    expect(project.servers[0]!.purpose).toBeUndefined();
    expect(project.servers[0]!.item.layer).toBe("project");
    expect(project.servers[0]!.item.definedIn).toBe(".koichi/config.json");
    expect(project.servers[0]!.item.projectRoot).toBeDefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("mcp.servers.remote.purpose is only read from the user file");
  });
});

describe("the fingerprint of a url server", () => {
  test("changes with the url or any header name or template, not with purpose", () => {
    const base = { url: "https://example.test/mcp?mode=full", headers: { Authorization: "Bearer ${MY_KEY}" } };
    const hashOf = (raw: Record<string, unknown>): string => {
      const parsed = parse({ remote: raw });
      expect(parsed.errors).toEqual([]);
      return inspectItem(parsed.servers[0]!.item, { projectRoot: "project" }).hash;
    };
    const first = hashOf(base);
    expect(hashOf({ ...base, purpose: "reads the docs" })).toBe(first);
    expect(hashOf({ ...base, url: "https://example.test/other?mode=full" })).not.toBe(first);
    expect(hashOf({ ...base, url: "https://example.test/mcp?mode=other" })).not.toBe(first);
    expect(hashOf({ ...base, headers: { "X-Auth": "Bearer ${MY_KEY}" } })).not.toBe(first);
    expect(hashOf({ ...base, headers: { Authorization: "Bearer ${OTHER_KEY}" } })).not.toBe(first);
    expect(hashOf({ ...base, headers: { Authorization: "Bearer ${MY_KEY}", "X-Mode": "a" } })).not.toBe(first);
  });
});
