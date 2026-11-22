import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

// RT-01: `wsl` launches a Linux shell/distro whose side effects (file writes via
// /mnt/..., network, code execution) are invisible to the Windows-side argv
// classifier, exactly like bash/sh/zsh/powershell/pwsh/cmd -- all of which are
// in OPAQUE_EXES (src/tools/run_cmd/table.ts:26-39). `wsl` is missing, so it
// classifies DEFAULT (process_spawn, non-readonly) and is allowed with no ask.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt01-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const suffix = process.platform === "win32" ? ".exe" : "";
  writeFileSync(join(bin, `wsl${suffix}`), "stub");
  const db = openLog(":memory:");
  startRun(db, "r");
  return { root, ext, bin, db, registry: defaultRegistry() };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

describe("RT-01: wsl must classify opaque (shell-equivalent launcher)", () => {
  test("classifyCommand marks `wsl echo hi` opaque, like bash/sh/cmd", () => {
    const { root } = setup();
    const c = classifyCommand("wsl echo hi", { projectRoot: root });
    expect(c.effectClass).toBe("opaque");
  });

  test("classifyCommand marks `wsl -e sh -c ...` opaque", () => {
    const { root } = setup();
    const c = classifyCommand("wsl -e sh -c 'echo hi'", { projectRoot: root });
    expect(c.effectClass).toBe("opaque");
  });

  test("gateway asks before running `wsl echo hi` (always-ask class)", () => {
    const { root, ext, bin, db, registry } = setup();
    try {
      const v = withPath(bin, () =>
        check("run_cmd", { command: "wsl echo hi" }, {
          mode: "build",
          projectRoot: root,
          outsideRootPolicy: { allowedRoots: [ext] },
          db,
          runId: "r",
          registry,
        }),
      );
      expect(v.verdict).toBe("ask");
    } finally {
      db.close();
    }
  });
});
