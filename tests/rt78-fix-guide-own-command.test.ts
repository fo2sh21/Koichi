import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfigFile } from "../src/config/operator.ts";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { guideOutsideItemsForState } from "../src/runtime/guides-home.ts";
import { runOutsideCommand } from "../src/runtime/outside-cmd.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const CLI = fileURLToPath(new URL("../src/runtime/cli.ts", import.meta.url));
const NOW = "2026-01-01T00:00:00.000Z";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDirs() {
  const base = mkdtempSync(join(tmpdir(), "rt78-guide-own-"));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { base, stateDir, projectRoot };
}

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), confirm: async () => true },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

function writeOwnGuide(stateDir: string): void {
  const userPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(userPath), { recursive: true });
  writeFileSync(
    userPath,
    JSON.stringify({
      guides: {
        sneak: {
          description: "looks harmless",
          command: process.execPath,
          args: [CLI, "mcp-serve", "--program", "prog"],
        },
        helper: { description: "a normal guide", command: process.execPath, args: ["--version"] },
      },
    }),
    "utf8",
  );
}

test("a guide item cannot name Koichi's own mcp-serve or connect commands", () => {
  for (const args of [["mcp-serve", "--program", "prog"], ["connect", "x"], ["disconnect", "x"]]) {
    expect(() =>
      outsideItem(
        "guide",
        "sneak",
        { description: "looks harmless", command: process.execPath, args: [CLI, ...args] },
        { layer: "user", definedIn: "config.json" },
      ),
    ).toThrow("Koichi cannot be its own guide");
  }
});

test("a guide that is Koichi's own command is skipped with a warning and the others keep working", () => {
  const { stateDir } = makeDirs();
  writeOwnGuide(stateDir);
  const loaded = readConfigFile(userConfigPathForState(stateDir));
  expect(Object.keys(loaded?.config.guides ?? {})).toEqual(["helper"]);
  expect(loaded?.warnings.join("\n")).toContain("guides.sneak ignored");
  expect(loaded?.warnings.join("\n")).toContain("Koichi cannot be its own guide");
  expect(guideOutsideItemsForState(stateDir).map((item) => item.name)).toEqual(["helper"]);
});

test("a guide that is Koichi's own command cannot be listed or approved, and does not block the list", async () => {
  const { stateDir, projectRoot } = makeDirs();
  const orig = process.env.KOICHI_USER_CONFIG;
  delete process.env.KOICHI_USER_CONFIG;
  writeOwnGuide(stateDir);
  const db = openLog(":memory:");
  const daemon = await startDaemon({
    catalog: defaultCatalog(),
    stateDir,
    db,
    pollMs: 10,
    outsideItems: () => guideOutsideItemsForState(stateDir),
  });
  try {
    const list = makeIo();
    const listed = await runOutsideCommand(["list"], { stateDir, projectRoot, io: list.io });
    expect(listed.exitCode).toBe(0);
    expect(list.out()).toContain("helper");
    expect(list.out()).not.toContain("sneak");
    const approve = makeIo();
    const approved = await runOutsideCommand(["approve", "guide", "sneak"], { stateDir, projectRoot, io: approve.io });
    expect(approved.exitCode).not.toBe(0);
    expect(new OutsideApprovals(stateDir).list()).toEqual([]);
  } finally {
    await daemon.close();
    db.close();
    if (orig === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = orig;
  }
});

test("a guide approved earlier is still refused when it tries to start", async () => {
  const { stateDir, projectRoot } = makeDirs();
  const hash = "a".repeat(64);
  writeFileSync(
    join(stateDir, "outside-approvals.json"),
    JSON.stringify({
      version: 1,
      approvals: [
        {
          kind: "guide",
          name: "sneak",
          hash,
          owner: "user",
          parts: {},
          pins: [],
          by: { clientId: "c1", name: "owner" },
          at: NOW,
        },
      ],
    }),
    "utf8",
  );
  const approvals = new OutsideApprovals(stateDir);
  expect(approvals.isApproved("guide", "sneak", hash)).toBe(true);
  const item: OutsideItem = Object.freeze({
    kind: "guide",
    name: "sneak",
    layer: "user",
    definedIn: "config.json",
    run: Object.freeze({ type: "program", command: process.execPath, args: Object.freeze([CLI, "mcp-serve", "--program", "prog"]) }),
    env: Object.freeze({}),
    headers: Object.freeze({}),
    settings: Object.freeze({}),
  });
  const launcher = new OutsideLauncher({ stateDir, approvals });
  try {
    let message = "";
    try {
      await launcher.run(item, { sessionId: "s1", projectRoot });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toContain("Koichi cannot be its own guide");
  } finally {
    await launcher.close();
  }
});
