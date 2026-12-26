import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { handleOutsideMethod } from "../src/daemon/outside-methods.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { OutsideItem } from "../src/outside/item.ts";

const roots: string[] = [];

afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-r-outside-")));
  roots.push(base);
  const state = join(base, "state");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { state, project };
}

function human(): ConnectionContext {
  return {
    connectionId: "conn-human",
    channel: "pipe",
    client: { clientId: "person-1", name: "owner", kind: "human", scopes: ["read", "operate", "approve", "admin"], projects: [] },
    closed: false,
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  };
}

function makeItem(state: string, name: string, definedIn = "config.json"): OutsideItem {
  return {
    kind: "guide",
    name,
    layer: "user",
    definedIn: join(state, definedIn),
    run: { type: "program", command: process.execPath, args: ["-e", "console.log(1)"] },
    env: {},
    headers: {},
    settings: {},
  };
}

describe("lane r outside methods mask registered values", () => {
  test("list masks values in item names, errors and approval names, and the item can still be approved by its real name", () => {
    const key = ["lr3", "outside", "value", "abcdef", "24680"].join("");
    registerLoadedSecret(key);
    const { state, project } = scratch();
    const approvals = new OutsideApprovals(state);
    const named = makeItem(state, `bad-${key}`);
    const clash = makeItem(state, `bad-${key}`, "other-config.json");

    const listed = handleOutsideMethod(
      "outside.list",
      { projectRoot: project },
      human(),
      { approvals, outsideItems: () => [named, clash] },
    ) as { items: Array<{ name: string; card: string[] }>; errors: string[]; approvals: unknown[] };
    expect(JSON.stringify(listed)).not.toContain(key);
    expect(listed.items[0]!.name).toBe("bad-value hidden");
    expect(listed.items[0]!.card[0]).toBe("guide bad-value hidden");
    expect(listed.errors.length).toBeGreaterThan(0);
    expect(listed.errors.join("\n")).toContain("value hidden");

    const seen = inspectItem(named, { projectRoot: project });
    const approved = handleOutsideMethod(
      "outside.approve",
      { projectRoot: project, kind: "guide", name: named.name, hash: seen.hash },
      human(),
      { approvals, outsideItems: () => [named] },
    ) as { approval: { name: string } };
    expect(approved.approval.name).toBe("bad-value hidden");
    expect(JSON.stringify(approved)).not.toContain(key);

    const after = handleOutsideMethod(
      "outside.list",
      { projectRoot: project },
      human(),
      { approvals, outsideItems: () => [named] },
    ) as { items: Array<{ state: string }>; approvals: Array<{ name: string }> };
    expect(after.items[0]!.state).toBe("approved");
    expect(after.approvals[0]!.name).toBe("bad-value hidden");
    expect(JSON.stringify(after)).not.toContain(key);
  });

  test("item names hide the item's own env values the same way its card does", () => {
    const own = ["own", "value", "qrstuv", "86420"].join("");
    const { state, project } = scratch();
    const approvals = new OutsideApprovals(state);
    const item: OutsideItem = { ...makeItem(state, `srv-${own}`), env: { TOKEN: own } };
    const listed = handleOutsideMethod(
      "outside.list",
      { projectRoot: project },
      human(),
      { approvals, outsideItems: () => [item] },
    ) as { items: Array<{ name: string; card: string[] }> };
    expect(JSON.stringify(listed)).not.toContain(own);
    expect(listed.items[0]!.name).toBe("srv-value hidden");
    expect(listed.items[0]!.card[0]).toBe("guide srv-value hidden");
    const seen = inspectItem(item, { projectRoot: project });
    const approved = handleOutsideMethod(
      "outside.approve",
      { projectRoot: project, kind: "guide", name: item.name, hash: seen.hash },
      human(),
      { approvals, outsideItems: () => [item] },
    ) as { approval: { name: string } };
    expect(approved.approval.name).toBe("srv-value hidden");
    expect(JSON.stringify(approved)).not.toContain(own);
  });

  test("thrown error messages mask registered values", () => {
    const key = ["lr3", "throw", "value", "ghijkl", "13579"].join("");
    registerLoadedSecret(key);
    const { state, project } = scratch();
    const approvals = new OutsideApprovals(state);
    let message = "";
    try {
      handleOutsideMethod(
        "outside.approve",
        { projectRoot: project, kind: "guide", name: `bad-${key}`, hash: "a".repeat(64) },
        human(),
        { approvals, outsideItems: () => [] },
      );
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toContain("value hidden");
    expect(message).not.toContain(key);
  });

  test("ordinary names and errors come out unchanged", () => {
    const { state, project } = scratch();
    const approvals = new OutsideApprovals(state);
    const plain = makeItem(state, "good-guide");
    const listed = handleOutsideMethod(
      "outside.list",
      { projectRoot: project },
      human(),
      { approvals, outsideItems: () => [plain] },
    ) as { items: Array<{ name: string }>; errors: string[] };
    expect(listed.items[0]!.name).toBe("good-guide");
    expect(listed.errors).toEqual([]);
    const seen = inspectItem(plain, { projectRoot: project });
    expect(() =>
      handleOutsideMethod(
        "outside.approve",
        { projectRoot: project, kind: "guide", name: "missing-guide", hash: seen.hash },
        human(),
        { approvals, outsideItems: () => [plain] },
      ),
    ).toThrow("no guide named missing-guide is set up here");
  });
});
