import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem, type Inspected } from "../src/outside/inspect.ts";
import { outsideItem, type OutsideItem, type OutsideKind } from "../src/outside/item.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "runtime", "cli.ts");
const KINDS: Array<[OutsideKind, string]> = [
  ["mcp-server", "MCP server"],
  ["hook", "hook"],
  ["language-server", "language server"],
];
const made: string[] = [];

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "outside-own-"));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  for (const d of [root, stateDir]) mkdirSync(d, { recursive: true });
  return { base, root, stateDir };
}

const person = { clientId: "c1", name: "owner", kind: "human" as const, scopes: ["read", "admin"] };

describe("outside items cannot run Koichi's own connection commands", () => {
  test("every kind and wrapper is refused when read, whatever --state-dir says", () => {
    const { root, stateDir } = scratch();
    const other = join(root, "other");
    const commands: Array<[string, string[]]> = [
      ["koichi", ["mcp-serve"]],
      ["npx", ["-y", "koichi", "mcp-serve"]],
      ["cmd", ["/c", "koichi", "connect", "x"]],
      ["powershell", ["-Command", "koichi disconnect x"]],
      ["sh", ["-c", "koichi mcp-serve --state-dir " + other]],
      ["bun", [CLI, "connect", "x", "--state-dir", other]],
      ["bun", [CLI, "disconnect", "x"]],
      ["koichi", ["mcp-serve", "--state-dir", stateDir]],
    ];
    for (const [kind, label] of KINDS) {
      for (const [command, args] of commands) {
        const source =
          kind === "language-server"
            ? { layer: "user" as const, definedIn: "config.json" }
            : { layer: "project" as const, definedIn: "config.json", projectRoot: root };
        const raw = { command, args, ...(kind === "language-server" ? { root, program: command, arguments: args } : {}) };
        expect(() => outsideItem(kind, "own", raw, source)).toThrow(`Koichi cannot be its own ${label}`);
      }
    }
  });

  test("reading an MCP config reports the plain reason and drops the server", () => {
    const { base, root, stateDir } = scratch();
    const userPath = join(base, "user-config.json");
    writeFileSync(
      userPath,
      JSON.stringify({ mcp: { servers: { self: { command: "npx", args: ["-y", "koichi", "mcp-serve"] } } } }),
    );
    const warnings: string[] = [];
    const config = loadMcpServers({ userPath, projectRoot: root, warnings, stateDir });
    expect(config.servers).toEqual([]);
    expect(config.errors.join("\n")).toContain("Koichi cannot be its own MCP server");
  });

  test("approval and inspection refuse an item that names one of the commands", () => {
    const { base, stateDir } = scratch();
    const item = Object.freeze({
      kind: "mcp-server" as const,
      name: "own",
      layer: "user" as const,
      definedIn: "config.json",
      run: Object.freeze({ type: "program" as const, command: "koichi", args: Object.freeze(["mcp-serve"]) }),
      env: Object.freeze({}),
      headers: Object.freeze({}),
      settings: Object.freeze({}),
    }) as OutsideItem;
    const seen = { hash: "a".repeat(64), parts: {}, pins: [], warnings: [] } as Inspected;
    const store = new OutsideApprovals(stateDir);
    expect(() => store.approve(item, seen, person)).toThrow("Koichi cannot be its own MCP server");
    expect(() => inspectItem(item, { projectRoot: base })).toThrow("Koichi cannot be its own MCP server");
    expect(store.list()).toEqual([]);
  });
});
