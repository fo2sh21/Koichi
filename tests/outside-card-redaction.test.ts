import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { itemCard, listTooLongCard } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
let state: string;
let project: string;
let approvals: OutsideApprovals;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "rt72o-card-")));
  state = join(base, "state");
  mkdirSync(state);
  project = join(base, "proj");
  mkdirSync(project);
  writeFileSync(join(project, "srv.js"), "process.exit(0);\n");
  approvals = new OutsideApprovals(state);
  env = { ...process.env };
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const card = (item: OutsideItem) => itemCard(item, approvals, { projectRoot: project, env });
const projectItem = (kind: "mcp-server" | "hook" | "skill", name: string, raw: Record<string, unknown>, definedIn = join(project, ".koichi", "config.json")) =>
  outsideItem(kind, name, raw, { layer: "project", definedIn, projectRoot: project });

describe("approval card registered value masking", () => {
  test("masks registered values in command and args for every item kind and run form", () => {
    const marker = ["zzcard", "value", "11223344"].join("");
    registerLoadedSecret(marker);
    const code = `console.log('${marker}')`;
    const items: OutsideItem[] = [
      projectItem("mcp-server", "mcp-prog", { command: "node", args: ["./srv.js", code] }),
      projectItem("hook", "hook-prog", { command: "node", args: ["./srv.js", code] }),
      outsideItem(
        "guide",
        "guide-prog",
        { description: "Guide", command: process.execPath, args: ["-e", code] },
        { layer: "user", definedIn: join(base, "user-config.json") },
      ),
      outsideItem(
        "mcp-server",
        "mcp-addr",
        { url: `https://example.com/${marker}/mcp?q=${encodeURIComponent(marker)}`, headers: { Authorization: `Bearer ${marker}` } },
        { layer: "user", definedIn: join(base, "user-config.json") },
      ),
    ];
    const folder = join(project, `folder-${marker}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "hint.md"), "text\n");
    items.push(projectItem("skill", "skill-folder", { folder, settings: { note: marker } }));

    for (const item of items) {
      const got = card(item);
      const text = got.lines.join("\n");
      expect(text).not.toContain(marker);
      expect(got.lines.some((line) => line.includes("value hidden"))).toBe(true);
    }

    const program = card(items[0]!);
    const runAt = program.lines.findIndex((line) => line.startsWith("Command:"));
    expect(program.lines[runAt]).not.toContain(marker);
    expect(program.lines[runAt]).toContain("value hidden");
    expect(program.lines[runAt + 1]).toBe(
      `Warning: part of this is hidden because it repeats a value from the item's variables, headers or settings; read it in ${items[0]!.definedIn} before you say yes`,
    );
    expect(card(items[2]!).lines.some((line) => line.startsWith("Starts:") && line.includes("value hidden"))).toBe(true);
  });

  test("shows masked definedIn paths and keeps the hash over the real value", () => {
    const first = ["zzpath", "value", "22334455"].join("");
    const second = ["zzpath", "value", "66778899"].join("");
    registerLoadedSecret(first);
    registerLoadedSecret(second);
    const definedIn = join(project, `.koichi-${first}`, "config.json");
    const one = projectItem("mcp-server", "h1", { command: "node", args: ["./srv.js", first] }, definedIn);
    const two = projectItem("mcp-server", "h1", { command: "node", args: ["./srv.js", second] }, definedIn);
    const gotOne = card(one);
    expect(gotOne.lines.join("\n")).not.toContain(first);
    expect(gotOne.lines[1]).toContain("value hidden");
    expect(gotOne.hash).toBe(inspectItem(one, { projectRoot: project, env }).hash);
    expect(gotOne.hash).not.toBe(inspectItem(two, { projectRoot: project, env }).hash);
    approvals.approve(one, inspectItem(one, { projectRoot: project, env }), person);
    expect(card(one).state).toBe("approved");
    expect(card(two).state).toBe("changed");
  });

  test("short list form and oversized refusal mask registered values and still refuse approval", () => {
    const nameValue = ["zzshort", "value", "33445566"].join("");
    registerLoadedSecret(nameValue);
    const item = projectItem("mcp-server", nameValue, { command: "node", args: ["./srv.js", nameValue] });
    const short = listTooLongCard(item);
    expect(short.state).toBe("broken");
    expect(short.hash).toBeUndefined();
    expect(short.lines.join("\n")).not.toContain(nameValue);
    expect(short.lines.join("\n")).toContain("value hidden");
    expect(short.lines.join("\n")).toContain("too long to list this card");

    const huge = projectItem("mcp-server", nameValue, { command: "node", args: ["./srv.js", nameValue, "x".repeat(300 * 1024)] });
    const oversized = card(huge);
    expect(oversized.state).toBe("broken");
    expect(oversized.hash).toBeUndefined();
    expect(oversized.tooLarge).toBe(true);
    expect(oversized.lines.join("\n")).not.toContain(nameValue);
    expect(oversized.lines.join("\n")).toContain("too large to show in full");
  });
});
