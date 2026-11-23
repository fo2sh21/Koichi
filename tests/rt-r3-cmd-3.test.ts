import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

// touch creates a file, ln/link create links, rsync copies a tree, and
// find -fprint/-fprint0/-fprintf/-fls write the match listing to a file.
// None of these destinations is in positionalWriteTargets/flagWriteValues
// (the round-2 fix taught those tables about rm/cp/mv/install/tee/dd/git
// dests, curl -o, sort -o, unzip -d and tar -f, but not these), so an
// outside-root destination reports outsideWrite:false and the write is
// allowed in build mode with no ask.
const STUBS = ["touch", "ln", "link", "rsync", "find"];

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt3-cmd3-3-")));
  const root = join(base, "proj");
  const outside = join(base, "outside");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const exe = process.platform === "win32" ? ".exe" : "";
  for (const name of STUBS) writeFileSync(join(bin, name + exe), "stub");
  const db = openLog(":memory:");
  startRun(db, "r");
  const registry = createRegistry([runCmdTool]);
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  return {
    root,
    outside,
    db,
    opts: (mode: "build" | "plan" = "build") => ({
      mode,
      projectRoot: root,
      db,
      runId: "r",
      registry,
      outsideRootPolicy: { allowedRoots: [] as string[] },
    }),
    done() {
      process.env.PATH = saved;
      db.close();
    },
  };
}

function verdictOf(h: ReturnType<typeof setup>, command: string) {
  return check("run_cmd", { command }, h.opts() as never) as { verdict: string; askScope?: string };
}

describe("rt3-cmd cmd3-3: write destinations escape outside-write", () => {
  test("touch outside the root asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `touch ${h.outside}/x`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("ln -s outside the root asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `ln -s a ${h.outside}/x`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("rsync to an outside destination asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `rsync -av src ${h.outside}/dst`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("find -fprint outside the root asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `find . -fprint ${h.outside}/x`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("classification marks outside write destinations as outsideWrite", () => {
    const h = setup();
    try {
      const root = h.root;
      expect(classifyCommand(`touch ${h.outside}/x`, { projectRoot: root }).outsideWrite).toBe(true);
      expect(classifyCommand(`ln -s a ${h.outside}/x`, { projectRoot: root }).outsideWrite).toBe(true);
      expect(classifyCommand(`rsync -av src ${h.outside}/dst`, { projectRoot: root }).outsideWrite).toBe(true);
      expect(classifyCommand(`find . -fprint ${h.outside}/x`, { projectRoot: root }).outsideWrite).toBe(true);
      expect(classifyCommand(`find . -fprint0 ${h.outside}/x`, { projectRoot: root }).outsideWrite).toBe(true);
    } finally {
      h.done();
    }
  });
});
