import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals, outsideApprovalsPath, type Approver } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-card-owner-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function changedLine(name: string, first: "user" | "project", second: "user" | "project"): string {
  const dir = mkdtempSync(join(base, "t-"));
  const project = join(dir, "proj");
  mkdirSync(project);
  writeFileSync(join(project, "s.js"), "1");
  const approvals = new OutsideApprovals(join(dir, "state"));
  const raw = (mode: string) => ({ command: "node", args: [join(project, "s.js")], env: { MODE: mode } });
  const one =
    first === "user"
      ? outsideItem("mcp-server", name, raw("1"), { layer: "user", definedIn: "user/config.json" })
      : outsideItem("mcp-server", name, raw("1"), { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
  approvals.approve(one, inspectItem(one, { projectRoot: project }), person);
  const two =
    second === "user"
      ? outsideItem("mcp-server", name, raw("2"), { layer: "user", definedIn: "user/config.json" })
      : outsideItem("mcp-server", name, raw("2"), { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
  const line = itemCard(two, approvals, { projectRoot: project }).lines.find((l) => l.startsWith("Changed since your last yes:"));
  return line ?? "";
}

test("a change of who defines the item is named even when other parts changed", () => {
  expect(changedLine("up", "user", "project")).toContain("variable MODE changed");
  expect(changedLine("up", "user", "project")).toContain("who defines it");
  const down = changedLine("down", "project", "user");
  expect(down).toContain("who defines it");
  const same = changedLine("same", "project", "project");
  expect(same).not.toContain("who defines it");
});

test("an approval file from before the owner field is still read", () => {
  const dir = mkdtempSync(join(base, "old-"));
  const project = join(dir, "proj");
  mkdirSync(project);
  writeFileSync(join(project, "s.js"), "1");
  const stateDir = join(dir, "state");
  const approvals = new OutsideApprovals(stateDir);
  const one = outsideItem("mcp-server", "old", { command: "node", args: ["./s.js"] }, { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
  const seen = inspectItem(one, { projectRoot: project });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    outsideApprovalsPath(stateDir),
    JSON.stringify({ version: 1, approvals: [{ kind: one.kind, name: one.name, hash: seen.hash, parts: seen.parts, pins: [], by: { clientId: "c1", name: "laptop" }, at: "2026-01-01T00:00:00.000Z" }] }),
  );
  expect(approvals.isApproved(one.kind, one.name, seen.hash)).toBe(true);
  const card = itemCard(one, approvals, { projectRoot: project });
  expect(card.state).toBe("approved");
});

test("an unapproved project hook that shares a name with an approved user hook shows as new", () => {
  const dir = mkdtempSync(join(base, "hook-"));
  const project = join(dir, "proj");
  mkdirSync(project);
  const script = join(project, "s.js");
  writeFileSync(script, "1");
  const approvals = new OutsideApprovals(join(dir, "state"));
  const hook = (layer: "user" | "project", mode: string) =>
    outsideItem("hook", "guard", { command: "node", args: [script], env: { MODE: mode }, job: "bodyguard" }, {
      layer,
      definedIn: "config.json",
      projectRoot: project,
    });
  const mine = hook("user", "1");
  approvals.approve(mine, inspectItem(mine, { projectRoot: project }), person);
  expect(itemCard(hook("project", "2"), approvals, { projectRoot: project }).state).toBe("new");
  expect(itemCard(hook("user", "2"), approvals, { projectRoot: project }).state).toBe("changed");
});
