import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "outside-approvals-schema-"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("approve() refuses an entry the store could not read back", () => {
  const stateDir = join(base, "state");
  const store = new OutsideApprovals(stateDir);
  const item = outsideItem("mcp-server", "bad", { command: "node" }, { layer: "user", definedIn: "config.json" });
  expect(() =>
    store.approve(item, { hash: "not-a-sha256", parts: {}, pins: [], warnings: [] }, person),
  ).toThrow("not valid");
  expect(() => store.list()).not.toThrow();
  expect(store.list()).toEqual([]);

  const good = inspectItem(item, { projectRoot: base });
  expect(store.approve(item, good, person).hash).toBe(good.hash);
  expect(store.list().map((a) => a.name)).toEqual(["bad"]);
});
