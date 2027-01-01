import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleOutsideMethod } from "../src/daemon/outside-methods.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, OUTSIDE_KINDS } from "../src/outside/item.ts";

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-lsp-outside-")));
  temps.push(base);
  const rootA = join(base, "proj-a");
  const rootB = join(base, "proj-b");
  const state = join(base, "state");
  const bin = join(base, "bin");
  for (const d of [rootA, rootB, state, bin]) mkdirSync(d, { recursive: true });
  const prog = join(bin, "fake-lsp.js");
  writeFileSync(prog, "console.log('v1');\n");
  writeFileSync(join(rootA, "index.ts"), "export const a = 1;\n");
  return { base, rootA, rootB, state, prog };
}

function makeItem(name: string, root: string, program: string, args: string[], definedIn = "config.json") {
  return outsideItem(
    "language-server",
    name,
    { command: program, args, root, program, arguments: args },
    { layer: "user", definedIn },
  );
}

describe("language-server outside kind", () => {
  test("is listed in OUTSIDE_KINDS and refused in project layer", () => {
    const { rootA, prog } = makeDirs();
    expect(OUTSIDE_KINDS).toContain("language-server");
    expect(() =>
      outsideItem(
        "language-server",
        "tsgo",
        { command: prog, args: ["--stdio"], root: rootA, program: prog, arguments: ["--stdio"] },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: rootA },
      ),
    ).toThrow("a project cannot set up a language server");
  });

  test("hash covers server name, root, program, and arguments, not file contents", () => {
    const { rootA, rootB, prog } = makeDirs();
    const itemA = makeItem("tsgo", rootA, prog, ["--lsp", "--stdio"]);
    const h1 = inspectItem(itemA, { projectRoot: rootA }).hash;

    writeFileSync(prog, "console.log('v2 totally different content');\n");
    writeFileSync(join(rootA, "index.ts"), "export const a = 2;\n");
    expect(inspectItem(itemA, { projectRoot: rootA }).hash).toBe(h1);

    expect(inspectItem(makeItem("tsgo", rootB, prog, ["--lsp", "--stdio"]), { projectRoot: rootB }).hash).not.toBe(h1);
    expect(inspectItem(makeItem("typescript", rootA, prog, ["--lsp", "--stdio"]), { projectRoot: rootA }).hash).not.toBe(h1);
    expect(inspectItem(makeItem("tsgo", rootA, prog + ".other", ["--lsp", "--stdio"]), { projectRoot: rootA }).hash).not.toBe(h1);
    expect(inspectItem(makeItem("tsgo", rootA, prog, ["--stdio"]), { projectRoot: rootA }).hash).not.toBe(h1);
  });

  test("does not scan the project folder when inspecting", () => {
    const { rootA, prog } = makeDirs();
    const missingRoot = join(rootA, "nonexistent");
    const item = makeItem("tsgo", missingRoot, join(rootA, "missing-bin.js"), ["--stdio"]);
    const seen = inspectItem(item, { projectRoot: rootA });
    expect(seen.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(seen.pins).toEqual([]);
    expect(seen.warnings).toEqual([]);
  });

  test("card shows server name, program, project folder, and network/build script warning", () => {
    const { rootA, state, prog } = makeDirs();
    const approvals = new OutsideApprovals(state);
    const item = makeItem("pyright", rootA, prog, ["--stdio"]);
    const card = itemCard(item, approvals, { projectRoot: rootA });
    expect(card.state).toBe("new");
    expect(card.lines).toContain("language-server pyright");
    expect(card.lines).toContain(`Program: ${prog}`);
    expect(card.lines).toContain(`Project folder: ${rootA}`);
    expect(card.lines).toContain("It may run this project's build scripts and use the network on its own.");
  });

  test("outside.list, outside.approve, and outside.remove handle language-server", () => {
    const { rootA, rootB, state, prog } = makeDirs();
    const approvals = new OutsideApprovals(state);
    const ctx = {
      client: { clientId: "h1", name: "owner", kind: "human", scopes: ["admin"], projects: [] },
    } as unknown as ConnectionContext;
    const itemA = makeItem("tsgo", rootA, prog, ["--stdio"]);
    const itemB = makeItem("tsgo", rootB, prog, ["--stdio"]);

    const listed = handleOutsideMethod("outside.list", { projectRoot: rootA }, ctx, {
      approvals,
      outsideItems: () => [itemA],
    }) as { items: Array<{ kind: string; name: string; state: string; hash: string }> };
    expect(listed.items[0]?.kind).toBe("language-server");
    expect(listed.items[0]?.state).toBe("new");

    handleOutsideMethod(
      "outside.approve",
      { projectRoot: rootA, kind: "language-server", name: "tsgo", hash: listed.items[0]!.hash },
      ctx,
      { approvals, outsideItems: () => [itemA] },
    );

    const cardA = itemCard(itemA, approvals, { projectRoot: rootA });
    const cardB = itemCard(itemB, approvals, { projectRoot: rootB });
    expect(cardA.state).toBe("approved");
    expect(cardB.state).toBe("new");

    const removed = handleOutsideMethod("outside.remove", { kind: "language-server", name: "tsgo" }, ctx, {
      approvals,
      outsideItems: () => [itemA],
    }) as { removed: number };
    expect(removed.removed).toBe(1);
    expect(itemCard(itemA, approvals, { projectRoot: rootA }).state).toBe("new");
  });

  test("card says changed when the program or arguments changed for the same root", () => {
    const { rootA, state, prog } = makeDirs();
    const approvals = new OutsideApprovals(state);
    const item = makeItem("tsgo", rootA, prog, ["--stdio"]);
    approvals.approve(item, inspectItem(item, { projectRoot: rootA }), {
      clientId: "h1",
      name: "owner",
      kind: "human",
      scopes: ["admin"],
    });

    const changedArgs = itemCard(makeItem("tsgo", rootA, prog, ["--stdio", "--extra"]), approvals, { projectRoot: rootA });
    expect(changedArgs.state).toBe("changed");
    expect(changedArgs.lines.some((l) => l.startsWith("Changed since your last yes:"))).toBe(true);

    const changedProgram = itemCard(makeItem("tsgo", rootA, prog + ".other", ["--stdio"]), approvals, { projectRoot: rootA });
    expect(changedProgram.state).toBe("changed");
  });
});
