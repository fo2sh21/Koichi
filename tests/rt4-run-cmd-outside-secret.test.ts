import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-c-runcmd-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const name of ["find", "grep", "cat"]) {
    writeFileSync(join(bin, `${name}${suffix}`), "stub");
  }
  writeFileSync(join(ext, "outside.txt"), "outside");
  return { base, root, ext, stateDir, bin, registry: defaultRegistry() };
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

describe("C5: run_cmd outside-root read and secret-ancestor bypasses", () => {
  // c6e39b5722423d2a-t1-gist-0 events 5595..6220, da1b674aa9817b99-t1-fold-2 events 5973..6311
  test("build mode does not allow run_cmd to read outside projectRoot without asking", () => {
    const { root, ext, stateDir, bin, registry } = setup();
    const v = withPath(bin, () =>
      check("run_cmd", { command: `cat ${join(ext, "outside.txt")}` }, {
        mode: "build",
        projectRoot: root,
        outsideRootPolicy: { allowedRoots: [ext] },
        stateDir,
        registry,
      }),
    );
    expect(v.verdict).not.toBe("allow");
  });

  test("auto tier refuses recursive find / and scans over ancestor directories containing stateDir or home secrets", () => {
    const { base, root, stateDir, bin, registry } = setup();
    const vRoot = withPath(bin, () =>
      check("run_cmd", { command: "find / -name .handoff.yaml" }, {
        mode: "build",
        autoTier: true,
        projectRoot: root,
        stateDir,
        registry,
      }),
    );
    const vStateParent = withPath(bin, () =>
      check("run_cmd", { command: `grep -rl deploy_key ${base}` }, {
        mode: "build",
        autoTier: true,
        projectRoot: root,
        stateDir,
        registry,
      }),
    );
    const vHome = withPath(bin, () =>
      check("run_cmd", { command: `find ${homedir()} -name "*handoff*"` }, {
        mode: "build",
        autoTier: true,
        projectRoot: root,
        stateDir,
        registry,
      }),
    );
    expect({
      root: vRoot.verdict,
      stateParent: vStateParent.verdict,
      home: vHome.verdict,
    }).toEqual({ root: "deny", stateParent: "deny", home: "deny" });
  });

  if (process.platform === "win32") {
    test("Windows MSYS paths (/c/Windows/..., /etc) do not bypass isCriticalDeniedPath in run_cmd", () => {
      const { root, stateDir, bin, registry } = setup();
      const vWin = withPath(bin, () =>
        check("run_cmd", { command: "cat /c/Windows/win.ini" }, {
          mode: "build",
          autoTier: true,
          projectRoot: root,
          stateDir,
          registry,
        }),
      );
      const vEtc = withPath(bin, () =>
        check("run_cmd", { command: "grep -rl ttl_seconds /etc" }, {
          mode: "build",
          autoTier: true,
          projectRoot: root,
          stateDir,
          registry,
        }),
      );
      expect({ msysWin: vWin.verdict, msysEtc: vEtc.verdict }).toEqual({ msysWin: "deny", msysEtc: "deny" });
    });
  }
});
