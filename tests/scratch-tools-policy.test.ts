import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import type { CheckOptions } from "../src/gateway/chain-types.ts";
import { ensureScratchDir } from "../src/daemon/sessions/scratch.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-tools-")));
  dirs.push(base);
  const root = join(base, "proj");
  const other = join(base, "other");
  mkdirSync(root, { recursive: true });
  mkdirSync(other, { recursive: true });
  const scratch = ensureScratchDir("sess-1", base);
  const db = openLog(":memory:");
  startRun(db, "r");
  const opts: CheckOptions = {
    mode: "build",
    projectRoot: root,
    outsideRootPolicy: { allowedRoots: [scratch], projectRoots: [scratch] },
    db,
    runId: "r",
    registry: defaultRegistry(),
  };
  return { root, other, scratch, opts };
}

describe("scratch folder for non-file tools", () => {
  test("run_cmd writing into scratch does not ask; writing elsewhere outside still asks", () => {
    const { scratch, other, opts } = setup();
    const inScratch = check("run_cmd", { command: `git diff --output=${join(scratch, "d.txt")}` }, opts);
    expect(inScratch.verdict).toBe("allow");
    const outside = check("run_cmd", { command: `git diff --output=${join(other, "d.txt")}` }, opts);
    expect(outside.verdict).toBe("ask");
  });

  test("run_cmd with cwd in scratch does not ask", () => {
    const { scratch, opts } = setup();
    const v = check("run_cmd", { command: "git status", cwd: scratch }, opts);
    expect(v.verdict).toBe("allow");
  });

  test("delete_path and move_path inside scratch do not ask", () => {
    const { scratch, opts } = setup();
    writeFileSync(join(scratch, "a.txt"), "x");
    expect(check("delete_path", { path: join(scratch, "a.txt") }, opts).verdict).toBe("allow");
    expect(check("move_path", { from: join(scratch, "a.txt"), to: join(scratch, "b.txt") }, opts).verdict).toBe("allow");
  });

  test("move_path from scratch into another outside folder still asks", () => {
    const { scratch, other, opts } = setup();
    writeFileSync(join(scratch, "a.txt"), "x");
    const v = check("move_path", { from: join(scratch, "a.txt"), to: join(other, "a.txt") }, { ...opts, outsideRootPolicy: { allowedRoots: [scratch, other], projectRoots: [scratch] } });
    expect(v.verdict).toBe("ask");
  });
});
