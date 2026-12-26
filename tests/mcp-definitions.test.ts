import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  definitionFilePath,
  definitionHash,
  mcpDefinitionsDir,
  openDefinitionStore,
  REASON_CHANGED_TOOL,
  REASON_NEW_TOOL,
} from "../src/mcp/definitions.ts";
import type { McpListing } from "../src/mcp/types.ts";

const tool = (name: string, description = "does a thing") => ({
  name,
  description,
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
});
const listing = (tools: McpListing["tools"]): McpListing => ({
  protocol: "2026-07-28",
  tools,
  resources: [{ uri: "file:///a", name: "a" }],
});

describe("mcp definitions", () => {
  test("definitionHash ignores key order and changes with every field", () => {
    const a = {
      name: "t",
      description: "d",
      inputSchema: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
      hints: { readOnlyHint: true, title: "T" },
    };
    const b = {
      hints: { title: "T", readOnlyHint: true },
      inputSchema: { properties: { b: { type: "number" }, a: { type: "string" } }, type: "object" },
      description: "d",
      name: "t",
    };
    expect(definitionHash(a)).toBe(definitionHash(b));
    expect(definitionHash({ ...a, name: "u" })).not.toBe(definitionHash(a));
    expect(definitionHash({ ...a, description: "e" })).not.toBe(definitionHash(a));
    expect(definitionHash({ ...a, inputSchema: { type: "object" } })).not.toBe(definitionHash(a));
    expect(definitionHash({ ...a, hints: { ...a.hints, destructiveHint: true } })).not.toBe(definitionHash(a));
    expect(definitionHash({ ...a, hints: undefined })).not.toBe(definitionHash(a));
  });

  test("baseline is all on, later changes are unchecked, old on definitions return on, off stays off", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-defs-"));
    let tick = 0;
    const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
    const store = openDefinitionStore(dir, now);
    const base = store.remember("srv", "v1", listing([tool("a"), tool("b")]));
    expect(base.tools.map((x) => [x.definition.name, x.status, x.textChecked])).toEqual([
      ["a", "on", false],
      ["b", "on", false],
    ]);
    expect(base.at).toBe("2026-01-01T00:00:00.000Z");
    const hashA = base.tools[0]!.defHash;
    expect(hashA).toBe(definitionHash(tool("a")));
    expect(definitionFilePath(dir, "srv")).toBe(join(mcpDefinitionsDir(dir), "srv.json"));

    expect(store.setStatus("srv", "v1", "a", hashA, "off", "not safe")).toBe(true);
    expect(store.setStatus("srv", "v1", "a", "0".repeat(64), "on")).toBe(false);
    const second = store.remember("srv", "v1", listing([tool("a"), tool("b", "changed now"), tool("c")]));
    const by = Object.fromEntries(second.tools.map((x) => [x.definition.name, x]));
    expect(by.a!.status).toBe("off");
    expect(by.a!.reason).toBe("not safe");
    expect(by.b!.status).toBe("unchecked");
    expect(by.b!.reason).toBe(REASON_CHANGED_TOOL);
    expect(by.b!.previous?.description).toBe("does a thing");
    expect(by.c!.status).toBe("unchecked");
    expect(by.c!.reason).toBe(REASON_NEW_TOOL);

    const reopened = openDefinitionStore(dir, now);
    expect(reopened.get("srv", "v1")?.tools.find((x) => x.definition.name === "a")?.status).toBe("off");
    const oldB = definitionHash(tool("b"));
    expect(reopened.setStatus("srv", "v1", "b", oldB, "off")).toBe(false);
    const back = reopened.remember("srv", "v1", listing([tool("a"), tool("b")]));
    expect(back.tools.map((x) => [x.definition.name, x.status])).toEqual([["a", "off"], ["b", "on"]]);
    const changedAgain = reopened.remember("srv", "v1", listing([tool("a"), tool("b", "changed now")]));
    expect(changedAgain.tools.find((x) => x.definition.name === "b")?.status).toBe("unchecked");

    const changedB = definitionHash(tool("b", "changed now"));
    expect(reopened.markTextChecked("srv", "v1", "b", changedB)).toBe(true);
    expect(reopened.markTextChecked("srv", "v1", "b", changedB)).toBe(true);
    expect(reopened.markTextChecked("srv", "v1", "b", "bogus")).toBe(false);
    expect(reopened.get("srv", "v1")!.tools.find((x) => x.definition.name === "b")!.textChecked).toBe(true);

    const fresh = reopened.remember("srv", "v2", listing([tool("b")]));
    expect(fresh.tools[0]!.status).toBe("on");
    expect(fresh.tools[0]!.textChecked).toBe(false);
  });

  test("broken or oversized files do not start a trusted baseline", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-defs-bad-"));
    mkdirSync(mcpDefinitionsDir(dir), { recursive: true });
    const path = definitionFilePath(dir, "srv");
    writeFileSync(path, "{not json", "utf8");
    const store = openDefinitionStore(dir);
    expect(store.get("srv", "v1")).toBeUndefined();
    expect(store.setStatus("srv", "v1", "a", "x", "off")).toBe(false);
    const afterBroken = store.remember("srv", "v1", listing([tool("a"), tool("b")]));
    expect(afterBroken.tools.map((x) => [x.definition.name, x.status, x.textChecked, x.reason])).toEqual([
      ["a", "unchecked", false, "earlier record could not be read"],
      ["b", "unchecked", false, "earlier record could not be read"],
    ]);
    truncateSync(path, 5 * 1024 * 1024 + 1);
    expect(store.get("srv", "v1")).toBeUndefined();
    const afterBig = store.remember("srv", "v2", listing([tool("a")]));
    expect(afterBig.tools[0]!.status).toBe("unchecked");
    expect(afterBig.tools[0]!.reason).toBe("earlier record could not be read");
  });

  test.if(process.platform !== "win32")("a symlinked definitions file does not start a baseline", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-defs-link-"));
    mkdirSync(mcpDefinitionsDir(dir), { recursive: true });
    const real = join(dir, "real.json");
    writeFileSync(real, JSON.stringify({ version: 1, items: [] }));
    symlinkSync(real, definitionFilePath(dir, "srv"));
    const store = openDefinitionStore(dir);
    expect(store.get("srv", "v1")).toBeUndefined();
    const out = store.remember("srv", "v1", listing([tool("a")]));
    expect(out.tools[0]!.status).toBe("unchecked");
    expect(out.tools[0]!.reason).toBe("earlier record could not be read");
  });

  test("an oversized listing is refused and leaves the old file alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-defs-size-"));
    const store = openDefinitionStore(dir);
    const first = store.remember("srv", "v1", listing([tool("a")]));
    const path = definitionFilePath(dir, "srv");
    const before = readFileSync(path, "utf8");
    const huge = tool("a", `changed ${"x".repeat(6 * 1024 * 1024)}`);
    expect(() => store.remember("srv", "v2", listing([huge]))).toThrow("the tool list of srv is too big to remember");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(store.get("srv", "v2")).toBeUndefined();
    expect(store.get("srv", "v1")?.tools[0]?.defHash).toBe(first.tools[0]!.defHash);
    expect(store.setStatus("srv", "v2", "a", definitionHash(huge), "on")).toBe(false);
    expect(store.get("srv", "v1")?.tools[0]?.status).toBe("on");
  });

  test("removed tools without a decision leave no record and only 20 items stay", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-defs-history-"));
    const store = openDefinitionStore(dir, () => new Date("2026-01-01T00:00:00.000Z"));
    store.remember("srv", "v1", listing([tool("a")]));
    store.remember("srv", "v1", listing([tool("a")]));
    store.remember("srv", "v1", listing([tool("a"), tool("scratch")]));
    store.remember("srv", "v1", listing([tool("a")]));
    const path = definitionFilePath(dir, "srv");
    const state = JSON.parse(readFileSync(path, "utf8"));
    expect(state.items[0].meta.map((entry: { tool: string }) => entry.tool)).toEqual(["a"]);
    for (let i = 0; i < 25; i++) store.remember("srv", `item-${String(i).padStart(2, "0")}`, listing([tool("a")]));
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.items).toHaveLength(20);
    expect(saved.items.map((item: { remembered: { itemHash: string } }) => item.remembered.itemHash)).toEqual(
      Array.from({ length: 20 }, (_, i) => `item-${String(i + 5).padStart(2, "0")}`),
    );
    expect(store.get("srv", "item-04")).toBeUndefined();
    expect(store.get("srv", "item-05")).toBeDefined();
    expect(store.get("srv", "item-24")).toBeDefined();
  });

  test("invalid server names never become a file path and forget removes data", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-defs-name-"));
    const store = openDefinitionStore(dir);
    expect(() => definitionFilePath(dir, "../evil")).toThrow();
    expect(() => store.remember("../evil", "v1", listing([tool("a")]))).toThrow();
    expect(store.get("../evil", "v1")).toBeUndefined();
    store.remember("srv", "v1", listing([tool("a")]));
    store.forget("srv");
    expect(store.get("srv", "v1")).toBeUndefined();
    store.forget("srv");
  });
});
