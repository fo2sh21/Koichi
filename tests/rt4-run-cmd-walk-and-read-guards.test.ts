import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt4-guards-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  const keysDir = join(base, "keys-parent", "keys");
  const bin = join(base, "bin");
  for (const d of [root, ext, stateDir, keysDir, bin]) mkdirSync(d, { recursive: true });
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const name of ["rg", "tree", "ls", "du", "grep", "find", "timeout", "head"]) {
    writeFileSync(join(bin, `${name}${suffix}`), "stub");
  }
  writeFileSync(join(ext, "note.txt"), "ext");
  return { base, root, ext, stateDir, keysDir, bin, registry: defaultRegistry() };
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

describe("run_cmd walk, MSYS, and outside-read edge cases", () => {
  test("refuses rg, tree, ls -R, and du over root or state/keys ancestors in auto tier", () => {
    const { base, root, stateDir, keysDir, bin, registry } = setup();
    const prevKeyDir = process.env.KOICHI_KEY_DIR;
    process.env.KOICHI_KEY_DIR = keysDir;
    try {
      withPath(bin, () => {
        const autoOpts = { mode: "build" as const, autoTier: true, projectRoot: root, stateDir, registry };
        expect(check("run_cmd", { command: "rg needle /" }, autoOpts).verdict).toBe("deny");
        expect(check("run_cmd", { command: `tree ${base}` }, autoOpts).verdict).toBe("deny");
        expect(check("run_cmd", { command: `ls -R ${base}` }, autoOpts).verdict).toBe("deny");
        expect(check("run_cmd", { command: `du -sh ${join(base, "keys-parent")}` }, autoOpts).verdict).toBe("deny");
      });
    } finally {
      if (prevKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
      else process.env.KOICHI_KEY_DIR = prevKeyDir;
    }
  });

  test("preserves in-workspace commands including grep patterns with slashes and non-recursive ls", () => {
    const { root, stateDir, bin, registry } = setup();
    withPath(bin, () => {
      const buildOpts = { mode: "build" as const, projectRoot: root, stateDir, registry };
      expect(check("run_cmd", { command: 'grep "/api/v1" src/routes.ts' }, buildOpts).verdict).toBe("allow");
      expect(check("run_cmd", { command: "rg needle" }, buildOpts).verdict).toBe("allow");
      expect(check("run_cmd", { command: "ls -la" }, buildOpts).verdict).toBe("allow");
      if (process.platform === "win32") {
        expect(check("run_cmd", { command: "timeout /T 5 /NOBREAK" }, buildOpts).verdict).toBe("allow");
        expect(check("run_cmd", { command: "tree /F" }, buildOpts).verdict).toBe("allow");
      }
    });
  });

  test("outside-root read commands ask outside_root in build mode and allow in auto tier", () => {
    const { root, ext, stateDir, bin, registry } = setup();
    withPath(bin, () => {
      const target = join(ext, "note.txt");
      const buildV = check("run_cmd", { command: `head -n 5 ${target}` }, { mode: "build", projectRoot: root, stateDir, registry });
      expect(buildV.verdict).toBe("ask");
      expect(buildV.askScope).toBe("outside_root");
      const autoV = check("run_cmd", { command: `head -n 5 ${target}` }, { mode: "build", autoTier: true, projectRoot: root, stateDir, registry });
      expect(autoV.verdict).toBe("allow");
    });
  });

  if (process.platform === "win32") {
    test("denies win32 MSYS critical POSIX prefixes (/usr, /root, /var, /bin, /sbin)", () => {
      const { root, stateDir, bin, registry } = setup();
      withPath(bin, () => {
        const autoOpts = { mode: "build" as const, autoTier: true, projectRoot: root, stateDir, registry };
        for (const p of ["/etc/passwd", "/usr/bin", "/root", "/var/log", "/bin/sh", "/sbin/init"]) {
          expect(check("run_cmd", { command: `ls ${p}` }, autoOpts).verdict).toBe("deny");
        }
      });
    });
  }
});
