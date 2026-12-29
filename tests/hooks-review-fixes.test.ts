import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookSet } from "../src/hooks/set.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

let base: string;
let count = 0;
const launchers: OutsideLauncher[] = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hooks-damaged-")));
});
afterEach(async () => {
  for (const launcher of launchers.splice(0)) await launcher.close();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function setup() {
  const root = join(base, `t-${++count}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const userPath = join(root, "config.json");
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  launchers.push(launcher);
  const open = (trustedFolder = true) =>
    HookSet.open({ projectRoot, stateDir, launcher, approvals, trustedFolder })!;
  return { root, projectRoot, stateDir, userPath, approvals, open };
}

describe("hook cards without tools", () => {
  test("notify and janitor cards show no Tools line", () => {
    const ws = setup();
    for (const job of ["notify", "janitor"]) {
      const item = outsideItem("hook", "ping", { job, command: "node" }, { layer: "user", definedIn: ws.userPath });
      const lines = itemCard(item, ws.approvals, { projectRoot: ws.projectRoot }).lines;
      expect(lines.some((line) => line.startsWith("Tools:"))).toBe(false);
    }
    const guard = outsideItem("hook", "guard", { job: "bodyguard", command: "node" }, { layer: "user", definedIn: ws.userPath });
    expect(itemCard(guard, ws.approvals, { projectRoot: ws.projectRoot }).lines).toContain("Tools: every tool");
  });
});

describe("damaged approvals with broken hooks", () => {
  test("a broken entry whose opening job is unknown blocks every tool", () => {
    const ws = setup();
    writeFileSync(ws.userPath, JSON.stringify({ hooks: { guard: { job: "bodyguard", command: "node", typo: 1 } } }));
    const set = ws.open();
    writeFileSync(join(ws.stateDir, "outside-approvals.json"), "{", "utf8");
    for (const tool of ["run_cmd", "read_file"]) {
      const guards = set.look("bodyguard", { tool });
      expect(guards).toHaveLength(1);
      expect(guards[0]!.state).toBe("changed");
      if (guards[0]!.state === "changed") {
        expect(guards[0]!.name).toBe("guard");
        expect(guards[0]!.hook).toBeNull();
        expect(guards[0]!.why).toContain("damaged");
      }
    }
  });

  test("a broken entry that appeared after opening also blocks while damaged", () => {
    const ws = setup();
    writeFileSync(ws.userPath, JSON.stringify({ hooks: { ping: { job: "notify", command: "node" } } }));
    const set = ws.open();
    writeFileSync(ws.userPath, JSON.stringify({ hooks: { ping: { job: "notify", command: "node" }, fresh: { job: "bodyguard", command: "node", typo: 1 } } }));
    writeFileSync(join(ws.stateDir, "outside-approvals.json"), "{", "utf8");
    const guards = set.look("bodyguard", { tool: "write_file" });
    expect(guards.map((g) => (g.state === "changed" ? g.name : ""))).toEqual(["fresh"]);
  });

  test("a broken entry whose opening job was known does not block the bodyguard", () => {
    const ws = setup();
    writeFileSync(ws.userPath, JSON.stringify({ hooks: { ping: { job: "notify", command: "node" } } }));
    const set = ws.open();
    writeFileSync(ws.userPath, JSON.stringify({ hooks: { ping: { job: "notify", command: "node", typo: 1 } } }));
    writeFileSync(join(ws.stateDir, "outside-approvals.json"), "{", "utf8");
    expect(set.look("bodyguard", { tool: "write_file" })).toEqual([]);
    const notes = set.look("notify");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.state).toBe("changed");
  });

  test("with intact approvals a broken entry with unknown job does not block", () => {
    const ws = setup();
    writeFileSync(ws.userPath, JSON.stringify({ hooks: { guard: { job: "bodyguard", command: "node", typo: 1 } } }));
    const set = ws.open();
    expect(set.look("bodyguard", { tool: "run_cmd" })).toEqual([]);
  });
});
