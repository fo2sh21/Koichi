import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-wa2-unparseable-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const name of ["node", "python", "head", "npx"]) {
    writeFileSync(join(bin, process.platform === "win32" ? `${name}.exe` : name), "stub");
  }
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  const db = openLog(":memory:");
  startRun(db, "r");
  const registry = createRegistry([runCmdTool]);
  const opts = { mode: "build" as const, projectRoot: root, db, runId: "r", registry };
  return {
    opts,
    done() {
      process.env.PATH = saved;
      db.close();
    },
  };
}

describe("wa2 k3: unparseable run_cmd denies without asking", () => {
  test("a redirection command is denied, not asked", () => {
    const h = setup();
    try {
      const v = check("run_cmd", { command: `python -c "print(123)" 2>&1 | head -n 100` }, h.opts);
      expect(v.verdict).toBe("deny");
      if (v.verdict === "deny") {
        expect(v.reason).toContain("cannot run an unparseable command");
      }
      expect("askScope" in v).toBe(false);
    } finally {
      h.done();
    }
  });

  test("a parseable opaque command still asks", () => {
    const h = setup();
    try {
      const v = check("run_cmd", { command: "npx foo" }, h.opts);
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("always_ask_class");
    } finally {
      h.done();
    }
  });
});
