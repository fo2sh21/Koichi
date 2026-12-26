import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedToolsPath, openAllowedTools, type AllowedBy } from "../src/mcp/allowed.ts";

const admin: AllowedBy = { clientId: "c1", name: "Ada", kind: "human", scopes: ["admin"] };
describe("mcp allowed tools", () => {
  test("allow, list, match exact hash, replace, forget", () => {
    const dir = mkdtempSync(join(tmpdir(), "koichi-mcpallow-"));
    const store = openAllowedTools(dir, () => new Date("2026-02-03T04:05:06.000Z"));
    expect(store.isAllowed("srv__a", "h1")).toBe(false);
    const entry = store.allow({ tool: "srv__a", defHash: "h1", by: admin });
    expect(entry).toEqual({ tool: "srv__a", defHash: "h1", by: { clientId: "c1", name: "Ada" }, at: "2026-02-03T04:05:06.000Z" });
    expect(store.isAllowed("srv__a", "h1")).toBe(true);
    expect(store.isAllowed("srv__a", "h2")).toBe(false);
    expect(store.isAllowed("other", "h1")).toBe(false);
    store.allow({ tool: "srv__a", defHash: "h2", by: admin });
    expect(store.list().length).toBe(1);
    expect(store.isAllowed("srv__a", "h1")).toBe(false);
    expect(store.isAllowed("srv__a", "h2")).toBe(true);
    expect(openAllowedTools(dir).isAllowed("srv__a", "h2")).toBe(true);
    expect(store.forget("srv__a")).toBe(true);
    expect(store.forget("srv__a")).toBe(false);
    expect(store.isAllowed("srv__a", "h2")).toBe(false);
  });
  test("non-admin or non-human cannot allow", () => {
    const dir = mkdtempSync(join(tmpdir(), "koichi-mcpallow-"));
    const store = openAllowedTools(dir);
    expect(() => store.allow({ tool: "t", defHash: "h", by: { clientId: "c", name: "n", kind: "model", scopes: ["admin"] } as unknown as AllowedBy })).toThrow();
    expect(() => store.allow({ tool: "t", defHash: "h", by: { clientId: "c", name: "n", scopes: ["read"] } as unknown as AllowedBy })).toThrow();
    expect(() => store.allow({ tool: "t", defHash: "h", by: { clientId: "c", name: "n" } as unknown as AllowedBy })).toThrow();
    expect(() => store.allow({ tool: "t", defHash: "h", by: { clientId: "c", name: "n", kind: "human" } as unknown as AllowedBy })).toThrow();
    expect(() => store.allow({ tool: "t", defHash: "h", by: { clientId: "c", name: "n", kind: "agent", scopes: ["admin"] } })).toThrow();
    expect(() => store.allow({ tool: "t", defHash: "h", by: { clientId: "c", name: "n", kind: "human", scopes: ["read"] } })).toThrow();
  });
  test("damaged file says so and allows nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "koichi-mcpallow-bad-"));
    const path = allowedToolsPath(dir);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{oops", "utf8");
    const store = openAllowedTools(dir);
    expect(store.isAllowed("t", "h")).toBe(false);
    expect(() => store.list()).toThrow(/damaged/);
    expect(() => store.allow({ tool: "t", defHash: "h", by: admin })).toThrow(/damaged/);
  });
});
