import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotAPersonError, OutsideApprovals, changedParts, outsideApprovalsPath, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["read", "admin"] };
let base: string;
let stateDir: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "outside-approvals-"));
});
beforeEach(() => {
  stateDir = mkdtempSync(join(base, "s-"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function look(name: string, args: string[], env: Record<string, string> = {}) {
  const item = outsideItem("mcp-server", name, { command: "node", args, env }, { layer: "user", definedIn: "config.json" });
  return { item, seen: inspectItem(item, { projectRoot: base }) };
}

describe("outside approvals", () => {
  test("a yes covers one item with one content, and survives a restart", () => {
    const store = new OutsideApprovals(stateDir);
    const a = look("docs", ["--version"]);
    store.approve(a.item, a.seen, person);
    const again = new OutsideApprovals(stateDir);
    expect(again.isApproved("mcp-server", "docs", a.seen.hash)).toBe(true);
    expect(again.isApproved("mcp-server", "other", a.seen.hash)).toBe(false);
    expect(again.isApproved("hook", "docs", a.seen.hash)).toBe(false);
    expect(again.isApproved("mcp-server", "docs", look("docs", ["--help"]).seen.hash)).toBe(false);
    expect(again.latest("mcp-server", "docs")!.by).toEqual({ clientId: "c1", name: "laptop" });
  });

  test("only a person's client with admin can say yes", () => {
    const store = new OutsideApprovals(stateDir);
    const a = look("docs", []);
    expect(() => store.approve(a.item, a.seen, { ...person, kind: "agent" })).toThrow(NotAPersonError);
    expect(() => store.approve(a.item, a.seen, { ...person, scopes: ["read", "operate", "approve"] })).toThrow(NotAPersonError);
    expect(store.list()).toEqual([]);
  });

  test("removing takes back every content of the name and tells the listeners", () => {
    const store = new OutsideApprovals(stateDir);
    for (const args of [["a"], ["b"]]) {
      const one = look("docs", args);
      store.approve(one.item, one.seen, person);
    }
    const other = look("mail", []);
    store.approve(other.item, other.seen, person);
    const told: string[] = [];
    store.onRemoved((kind, name) => told.push(`${kind} ${name}`));
    expect(store.remove("mcp-server", "docs")).toBe(2);
    expect(told).toEqual(["mcp-server docs"]);
    expect(store.list().map((a) => a.name)).toEqual(["mail"]);
  });

  test("a damaged file approves nothing and is not overwritten", () => {
    const store = new OutsideApprovals(stateDir);
    const a = look("docs", []);
    for (const text of ["{", "[]", '{"version":1,"approvals":[{"kind":"mcp-server","name":"docs"}]}']) {
      writeFileSync(outsideApprovalsPath(stateDir), text);
      expect(() => store.isApproved("mcp-server", "docs", a.seen.hash)).toThrow("invalid");
      expect(() => store.approve(a.item, a.seen, person)).toThrow("invalid");
      expect(readFileSync(outsideApprovalsPath(stateDir), "utf8")).toBe(text);
    }
  });

  test("the file holds no configured value, and what changed is named", () => {
    const value = ["my", "hidden", "value"].join("-");
    const store = new OutsideApprovals(stateDir);
    const a = look("docs", ["a"], { API_KEY: value });
    store.approve(a.item, a.seen, person);
    expect(readFileSync(outsideApprovalsPath(stateDir), "utf8")).not.toContain(value);
    const b = look("docs", ["a", "b"], { API_KEY: `${value}2` });
    expect(changedParts(store.latest("mcp-server", "docs")!.parts, b.seen.parts)).toEqual(["argument 2 added", "variable API_KEY changed"]);
  });
});
