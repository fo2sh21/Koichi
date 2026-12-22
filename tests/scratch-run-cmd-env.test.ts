import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import type { RunCmdResult } from "../src/tools/run_cmd/exec.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const EXE = process.platform === "win32" ? ".EXE" : "";
const dirs: string[] = [];
let savedPath: string | undefined;
let root = "";
let bin = "";

function childEnvDump(commandExtra?: Record<string, unknown>, ctxExtra?: Record<string, unknown>): Promise<RunCmdResult> {
  return runCmdTool.run({ command: `node ${join(bin, "env.mjs")}`, ...(commandExtra ?? {}) }, {
    projectRoot: root,
    ...(ctxExtra ?? {}),
  }) as Promise<RunCmdResult>;
}

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-runenv-")));
  dirs.push(base);
  root = join(base, "proj");
  bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "env.mjs"), "process.stdout.write(JSON.stringify(process.env));\n");
  const nodeLink = join(bin, `node${EXE}`);
  try {
    linkSync(process.execPath, nodeLink);
  } catch {
    try {
      symlinkSync(process.execPath, nodeLink);
    } catch {
      copyFileSync(process.execPath, nodeLink);
    }
  }
  savedPath = process.env.PATH;
  process.env.PATH = bin;
});

afterAll(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("scratch run_cmd child env", () => {
  test("KOICHI_SCRATCH and the temp vars point at the scratch dir when set", async () => {
    const scratch = join(root, "..", "scratch-sess");
    const r = await childEnvDump({}, { scratchDir: scratch });
    expect(r.exitCode).toBe(0);
    const env = JSON.parse(r.output) as Record<string, string | undefined>;
    const shown = scrubStringWithFlag(scratch).out;
    expect(env["KOICHI_SCRATCH"]).toBe(shown);
    if (process.platform === "win32") {
      expect(env["TMP"]).toBe(shown);
      expect(env["TEMP"]).toBe(shown);
    } else {
      expect(env["TMPDIR"]).toBe(shown);
    }
  });

  test("the temp vars are untouched when no scratch dir is present", async () => {
    const r = await childEnvDump();
    expect(r.exitCode).toBe(0);
    const env = JSON.parse(r.output) as Record<string, string | undefined>;
    expect(env["KOICHI_SCRATCH"]).toBeUndefined();
    if (process.platform === "win32") {
      expect(env["TMP"]).toBe(scrubStringWithFlag(process.env.TMP!).out);
      expect(env["TEMP"]).toBe(scrubStringWithFlag(process.env.TEMP!).out);
    } else {
      expect(env["TMPDIR"]).toBeUndefined();
    }
  });
});
