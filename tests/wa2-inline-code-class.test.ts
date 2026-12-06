import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { matchingPolicyGrant } from "../src/gateway/grant-match.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-wa2-inline-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const name of ["node", "bun", "python"]) {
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

describe("wa2 k4: inline interpreter code classifies like script runs", () => {
  test("python -c classifies exactly like python app.py", () => {
    const h = setup();
    try {
      const inline = classifyCommand(`python -c "print(1)"`, { projectRoot: h.opts.projectRoot });
      const script = classifyCommand("python app.py", { projectRoot: h.opts.projectRoot });
      expect(inline).toEqual(script);
      expect(inline).toMatchObject({ effectClass: "process_spawn", readOnly: false, runsProjectCode: true });
    } finally {
      h.done();
    }
  });

  test("node -e classifies exactly like node app.js", () => {
    const h = setup();
    try {
      const inline = classifyCommand(`node -e "1"`, { projectRoot: h.opts.projectRoot });
      const script = classifyCommand("node app.js", { projectRoot: h.opts.projectRoot });
      expect(inline).toEqual(script);
      expect(inline).toMatchObject({ effectClass: "process_spawn", readOnly: false, runsProjectCode: true });
    } finally {
      h.done();
    }
  });

  test("bun -e classifies like bun app.ts (arity-2 grant key unchanged)", () => {
    const h = setup();
    try {
      const inline = classifyCommand(`bun -e "1"`, { projectRoot: h.opts.projectRoot });
      const script = classifyCommand("bun app.ts", { projectRoot: h.opts.projectRoot });
      // Effect classification is identical; grantKey keeps bun's pre-existing
      // arity-2 form ("run_cmd:bun -e" vs "run_cmd:bun app.ts"), unchanged by this fix.
      expect(inline).toMatchObject({ effectClass: "process_spawn", readOnly: false, runsProjectCode: true });
      expect(inline).toMatchObject({
        effectClass: script.effectClass,
        readOnly: script.readOnly,
        runsProjectCode: script.runsProjectCode,
        outsideWrite: script.outsideWrite,
      });
    } finally {
      h.done();
    }
  });

  test("inline one-liners no longer force an opaque always-ask", () => {
    const h = setup();
    try {
      for (const command of [`python -c "print(1)"`, `node -e "1"`]) {
        const v = check("run_cmd", { command }, h.opts);
        expect(v.verdict).toBe("allow");
      }
    } finally {
      h.done();
    }
  });

  test("a tainted run still follows the project-code rule for both forms", () => {
    const h = setup();
    try {
      const cmds = [`python -c "print(1)"`, "python app.py", `node -e "1"`, "node app.js", `bun -e "1"`, "bun app.ts"];
      for (const cmd of cmds) {
        const args = { command: cmd };
        const c = classifyCommand(cmd, { projectRoot: h.opts.projectRoot });
        expect(c.runsProjectCode).toBe(true);
        expect(matchingPolicyGrant([{ tool: "run_cmd", grantKey: c.grantKey }], "run_cmd", args, c)).toBeUndefined();
        expect(matchingPolicyGrant([{ tool: "run_cmd", grantKey: c.grantKey, taint: true }], "run_cmd", args, c)).toBe(0);
      }
    } finally {
      h.done();
    }
  });
});
