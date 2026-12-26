import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMcpConfig } from "../src/config/mcp.ts";
import { inspectItem } from "../src/outside/inspect.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("parseMcpConfig servers", () => {
  test("parses valid servers and takes purpose and type out of the item", () => {
    const warnings: string[] = [];
    const parsed = parseMcpConfig(
      "config.json",
      {
        servers: {
          github: {
            command: "npx",
            args: ["-y", "pkg@1.2.3"],
            env: { TOKEN: "${GITHUB_TOKEN}" },
            purpose: "  issues and PRs  ",
          },
          docs: { command: "docs-mcp", type: "stdio", disabled: false },
        },
        showInFull: ["github__list_issues"],
      },
      warnings,
      "user",
    );
    expect(warnings).toEqual([]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["github", "docs"]);
    const github = parsed.servers[0]!;
    expect(github.purpose).toBe("issues and PRs");
    expect(github.item.kind).toBe("mcp-server");
    expect(github.item.layer).toBe("user");
    expect(github.item.definedIn).toBe("config.json");
    expect(github.item.run).toEqual({ type: "program", command: "npx", args: ["-y", "pkg@1.2.3"] });
    expect(github.item.env).toEqual({ TOKEN: "${GITHUB_TOKEN}" });
    expect(github.item.settings).toEqual({});
    expect("purpose" in parsed.servers[1]!).toBe(false);
    expect(parsed.servers[1]!.item.settings).toEqual({});
    expect(parsed.showInFull).toEqual(["github__list_issues"]);
  });

  test("purpose must be one line of at most 200 characters after trimming", () => {
    const warnings: string[] = [];
    const max = "p".repeat(200);
    const parsed = parseMcpConfig(
      "c.json",
      {
        servers: {
          good: { command: "node", purpose: ` ${max} ` },
          empty: { command: "node", purpose: "   " },
          long: { command: "node", purpose: "p".repeat(201) },
          multiline: { command: "node", purpose: "one\ntwo" },
          tabbed: { command: "node", purpose: "one\ttwo" },
          nul: { command: "node", purpose: "one\u0000two" },
          numeric: { command: "node", purpose: 5 },
        },
      },
      warnings,
      "user",
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["good", "empty", "long", "multiline", "tabbed", "nul", "numeric"]);
    expect(parsed.servers[0]!.purpose).toBe(max);
    for (const entry of parsed.servers.slice(1)) expect(entry.purpose).toBeUndefined();
    expect(warnings).toHaveLength(6);
    for (const name of ["empty", "long", "multiline", "tabbed", "nul", "numeric"]) {
      expect(warnings.some((w) => w.includes(`mcp.servers.${name}.purpose`))).toBe(true);
    }
  });

  test("purpose and showInFull are ignored with a warning outside the user file", () => {
    for (const layer of ["project", "local"] as const) {
      const root = tempDir("mcp-purpose-");
      const cfgPath = join(root, ".koichi", layer === "local" ? "config.local.json" : "config.json");
      const warnings: string[] = [];
      const parsed = parseMcpConfig(
        cfgPath,
        { servers: { docs: { command: "node", purpose: "reads docs" } }, showInFull: ["docs__read"] },
        warnings,
        layer,
      );
      expect(parsed.errors).toEqual([]);
      expect(parsed.servers).toHaveLength(1);
      expect(parsed.servers[0]!.purpose).toBeUndefined();
      expect(parsed.servers[0]!.item.layer).toBe(layer);
      expect(parsed.servers[0]!.item.definedIn).toBe(cfgPath);
      expect(parsed.servers[0]!.item.projectRoot).toBe(root);
      expect(parsed.showInFull).toEqual([]);
      expect(warnings).toHaveLength(2);
      expect(warnings.some((w) => w.includes("mcp.servers.docs.purpose is only read from the user file, ignored"))).toBe(true);
      expect(warnings.some((w) => w.includes("mcp.showInFull is only read from the user file, ignored"))).toBe(true);
    }
  });

  test("servers with url or headers are skipped and the others still load", () => {
    const parsed = parseMcpConfig(
      "c.json",
      {
        servers: {
          remote: { url: "https://example.test/mcp" },
          connected: { command: "node", headers: { Authorization: "x" } },
          local: { command: "node" },
        },
      },
      [],
      "user",
    );
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["local"]);
    expect(parsed.errors).toHaveLength(2);
    for (const error of parsed.errors) expect(error).toContain("servers reached over the internet are not supported yet");
  });

  test("unknown keys warn by name and are left out; disabled true omits the server", () => {
    const warnings: string[] = [];
    const parsed = parseMcpConfig(
      "c.json",
      {
        servers: {
          plain: { command: "node" },
          extra: { command: "node", cwd: "/tmp", type: "sse", extraKey: 1, type2: "x", disabled: false },
          stdio: { command: "node", type: "stdio" },
          off: { command: "node", disabled: true },
          "off-bad": { command: "node", disabled: "yes" },
        },
      },
      warnings,
      "user",
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["plain", "extra", "stdio", "off-bad"]);
    for (const entry of parsed.servers) expect(entry.item.settings).toEqual({});
    expect(warnings).toHaveLength(5);
    for (const key of ["cwd", "type", "extraKey", "type2"]) {
      expect(warnings.some((w) => w.includes(`mcp.servers.extra.${key}`))).toBe(true);
    }
    expect(warnings.some((w) => w.includes("mcp.servers.off-bad.disabled"))).toBe(true);
    expect(warnings.some((w) => w.includes("stdio"))).toBe(false);
    expect(warnings.some((w) => w.includes("off."))).toBe(false);
  });

  test("unsafe and bad server names are refused without hiding the good ones", () => {
    const raw = JSON.parse(
      '{"servers":{"good-one":{"command":"node"},"Bad_Name":{"command":"node"},"constructor":{"command":"node"},' +
        '"__proto__":{"command":"node"},"prototype":{"command":"node"},"toString":{"command":"node"},' +
        '"hasOwnProperty":{"command":"node"},"' +
        "a".repeat(33) +
        '":{"command":"node"}}}',
    );
    const parsed = parseMcpConfig("c.json", raw, [], "user");
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["good-one"]);
    expect(parsed.errors).toHaveLength(7);
    for (const error of parsed.errors) expect(error).toContain("in c.json");
    expect(Object.hasOwn(Object.prototype, "command")).toBe(false);
    expect(({} as Record<string, unknown>)["command"]).toBeUndefined();
  });

  test("one bad server is reported and never hides the others", () => {
    const parsed = parseMcpConfig(
      "c.json",
      {
        servers: {
          first: { command: "node" },
          noCommand: { args: ["x"] },
          emptyCommand: { command: "   " },
          badArgs: { command: "node", args: "not-a-list" },
          notObject: "node",
          last: { command: "node" },
        },
      },
      [],
      "user",
    );
    expect(parsed.servers.map((s) => s.item.name)).toEqual(["first", "last"]);
    expect(parsed.errors).toHaveLength(4);
  });

  test("bad top-level shapes throw, bad showInFull entries warn and are skipped", () => {
    expect(() => parseMcpConfig("c.json", [], [], "user")).toThrow("mcp must be an object");
    expect(() => parseMcpConfig("c.json", { servers: [] }, [], "user")).toThrow("mcp.servers must be an object");

    const warnings: string[] = [];
    const parsed = parseMcpConfig(
      "c.json",
      {
        servers: {},
        extra: true,
        showInFull: ["docs__read", "docs__", "__bad", "bad_name__tool", "a__b__c", 5, "docs__read"],
      },
      warnings,
      "user",
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.showInFull).toEqual(["docs__read", "a__b__c"]);
    expect(warnings).toHaveLength(5);
    expect(warnings.some((w) => w.includes('unknown key "mcp.extra"'))).toBe(true);

    const notList: string[] = [];
    const empty = parseMcpConfig("c.json", { showInFull: "docs__read" }, notList, "user");
    expect(empty.servers).toEqual([]);
    expect(empty.showInFull).toEqual([]);
    expect(notList).toHaveLength(1);
    expect(notList[0]).toContain("mcp.showInFull");
  });
});

describe("the item hash and purpose", () => {
  test("changing only purpose leaves the hash unchanged", () => {
    const root = tempDir("mcp-hash-");
    const script = join(root, "run.js");
    writeFileSync(script, "process.exit(0);\n", "utf8");
    const entry = { command: process.execPath, args: [script], env: { DOCS_MODE: "full" } };
    const hashOf = (raw: Record<string, unknown>): string => {
      const parsed = parseMcpConfig("config.json", { servers: { docs: raw } }, [], "user");
      expect(parsed.errors).toEqual([]);
      return inspectItem(parsed.servers[0]!.item, { projectRoot: root }).hash;
    };
    const plain = hashOf(entry);
    expect(hashOf({ ...entry, purpose: "reads the docs" })).toBe(plain);
    expect(hashOf({ ...entry, purpose: "something else entirely" })).toBe(plain);
    expect(hashOf({ ...entry, purpose: "x".repeat(200) })).toBe(plain);
  });

  test("changing one letter of command, args or env changes the hash", () => {
    const root = tempDir("mcp-hash-");
    const scriptA = join(root, "run-a.js");
    const scriptB = join(root, "run-b.js");
    writeFileSync(scriptA, "process.exit(0);\n", "utf8");
    writeFileSync(scriptB, "process.exit(0);\n", "utf8");
    const entry = { command: scriptA, args: ["--mode=one"], env: { DOCS_MODE: "full" } };
    const hashOf = (raw: Record<string, unknown>): string => {
      const parsed = parseMcpConfig("config.json", { servers: { docs: raw } }, [], "user");
      expect(parsed.errors).toEqual([]);
      return inspectItem(parsed.servers[0]!.item, { projectRoot: root }).hash;
    };
    const base = hashOf(entry);
    expect(hashOf({ ...entry, command: scriptB })).not.toBe(base);
    expect(hashOf({ ...entry, args: ["--mode=two"] })).not.toBe(base);
    expect(hashOf({ ...entry, env: { DOCS_MODE: "fUll" } })).not.toBe(base);
  });
});
