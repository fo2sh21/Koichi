import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

const STUBS = ["rg"];

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt3-cmd3-1-")));
  const root = join(base, "proj");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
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

// `rg --pre <prog>` executes <prog> as a preprocessor over the searched files
// (ripgrep manual: --pre <command>). Like find -exec/-okdir, xargs and env
// (fixed as cmd2-2 in round 2), it runs a further command the classifier never
// resolves or classifies, so the stage must be opaque. It is DEFAULT instead,
// so the nested program runs in build mode with no approval.
describe("rt3-cmd cmd3-1: rg --pre runs a nested program unasked", () => {
  for (const cmd of ["rg --pre evil pattern", "rg --pre=evil pattern"]) {
    test(`${cmd} is opaque`, () => {
      const h = setup();
      try {
        expect(classifyCommand(cmd, { projectRoot: h.root }).effectClass).toBe("opaque");
      } finally {
        h.done();
      }
    });
  }

  test("rg --pre asks for approval", () => {
    const h = setup();
    try {
      const v = check("run_cmd", { command: "rg --pre evil pattern" }, h.opts() as never) as {
        verdict: string;
        askScope?: string;
      };
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });
});
