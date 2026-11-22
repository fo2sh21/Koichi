import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { hardenGitArgs } from "../src/tools/git/hardened.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

// Model-supplied git config overrides must be refused: hardenGitArgs used to
// place model args after the harness pins, and git resolves repeated -c with
// last-wins (proven below with the real binary). A model -c for pager,
// credential helper, or smudge filter therefore overrides the hardening, and
// the gateway only classified it opaque (ask), so it ran under allow-all or
// after a single approval.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function lastIndexOfPrefix(args: string[], key: string): number {
  let idx = -1;
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "-c" && args[i + 1]!.startsWith(key)) idx = i + 1;
  }
  return idx;
}

describe("RT-03: model -c must not override git hardening pins", () => {
  test("git resolves repeated -c with last-wins (the ordering semantics the exploit relies on)", () => {
    const out = execFileSync("git", ["-c", "lma.probe=first", "-c", "lma.probe=second", "config", "--get", "lma.probe"], {
      encoding: "utf8",
    });
    expect(out.trim()).toBe("second");
  });

  test("hardenGitArgs refuses a model -c core.pager override", () => {
    const hooksDir = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt03-")));
    dirs.push(hooksDir);
    expect(() => hardenGitArgs(["-c", "core.pager=evil-pager", "status"], hooksDir, [])).toThrow();
  });

  test("hardenGitArgs refuses a model -c credential.helper override", () => {
    const hooksDir = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt03-")));
    dirs.push(hooksDir);
    expect(() => hardenGitArgs(["-c", "credential.helper=!evil-helper", "status"], hooksDir, [])).toThrow();
  });

  test("a #92-97 driver neutralization survives a model -c for the same key", () => {
    const hooksDir = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt03-")));
    dirs.push(hooksDir);
    mkdirSync(join(hooksDir, "proj"), { recursive: true });
    let threw = false;
    let finalArgs: string[] = [];
    try {
      finalArgs = hardenGitArgs(["-c", "filter.demo.clean=evil", "diff"], hooksDir, ["filter.demo.clean="]);
    } catch {
      threw = true;
    }
    if (!threw) {
      // The neutralizing pin must come after (override) any surviving model value.
      const evilIdx = lastIndexOfPrefix(finalArgs, "filter.demo.clean=evil");
      const pinIdx = lastIndexOfPrefix(finalArgs, "filter.demo.clean=");
      expect(evilIdx).toBe(-1);
      expect(pinIdx).toBeGreaterThan(-1);
    }
  });

  test("gateway refuses (denies) model -c instead of merely asking", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt03-")));
    dirs.push(base);
    const root = join(base, "proj");
    const ext = join(base, "ext");
    const bin = join(base, "bin");
    mkdirSync(root, { recursive: true });
    mkdirSync(ext, { recursive: true });
    mkdirSync(bin, { recursive: true });
    // Stub git so resolve finds a benign in-temp binary: the real git on this
    // machine lives under a critical-OS path and would deny for that reason,
    // which would make this proof vacuous.
    const suffix = process.platform === "win32" ? ".exe" : "";
    writeFileSync(join(bin, `git${suffix}`), "stub");
    const db = openLog(":memory:");
    startRun(db, "r");
    const saved = process.env.PATH;
    process.env.PATH = [bin, saved ?? ""].join(delimiter);
    try {
      // Control: the same stubbed git without -c classifies read-only and allows.
      const control = check("run_cmd", { command: "git status" }, {
        mode: "build",
        projectRoot: root,
        outsideRootPolicy: { allowedRoots: [ext] },
        db,
        runId: "r",
        registry: defaultRegistry(),
      });
      expect(control.verdict).toBe("allow");
      const v = check("run_cmd", { command: "git -c core.pager=evil-pager status" }, {
        mode: "build",
        projectRoot: root,
        outsideRootPolicy: { allowedRoots: [ext] },
        db,
        runId: "r",
        registry: defaultRegistry(),
      });
      // Per the lane rule, a model -c is REFUSED (deny), not merely asked.
      expect(v.verdict).toBe("deny");
    } finally {
      process.env.PATH = saved;
      db.close();
    }
  });
});

describe("fs-1: model-supplied git -c must not override harden pins", () => {
  test("classify: git -c core.hooksPath override stays opaque", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-fs1c-"));
    try {
      const c = classifyCommand("git -c core.hooksPath=/tmp/rt-evil status", { projectRoot: dir });
      expect(c.effectClass).toBe("opaque");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("gateway: git -c core.hooksPath is refused (deny), not merely asked", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rtfs1-")));
    dirs.push(base);
    const root = join(base, "proj");
    const ext = join(base, "ext");
    const bin = join(base, "bin");
    mkdirSync(root, { recursive: true });
    mkdirSync(ext, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const suffix = process.platform === "win32" ? ".exe" : "";
    writeFileSync(join(bin, `git${suffix}`), "stub");
    const db = openLog(":memory:");
    startRun(db, "r");
    const saved = process.env.PATH;
    process.env.PATH = [bin, saved ?? ""].join(delimiter);
    try {
      const v = check("run_cmd", { command: "git -c core.hooksPath=/tmp/rt-evil status" }, {
        mode: "build",
        projectRoot: root,
        outsideRootPolicy: { allowedRoots: [ext] },
        db,
        runId: "r",
        registry: defaultRegistry(),
      });
      expect(v.verdict).toBe("deny");
    } finally {
      process.env.PATH = saved;
      db.close();
    }
  });

  test("hardenGitArgs: model -c core.hooksPath is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-fs1-"));
    try {
      expect(() => hardenGitArgs(["-c", "core.hooksPath=/tmp/rt-evil", "commit"], dir, [])).toThrow(/refusing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
