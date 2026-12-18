import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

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
  const stateDir = join(base, "my-state");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(ext, "outside.txt"), "secret-value\n");
  writeFileSync(join(stateDir, "harness.json"), "{}\n");
  for (const name of ["find", "grep", "cat"]) {
    writeFileSync(join(bin, process.platform === "win32" ? `${name}.exe` : name), "stub");
  }
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const registry = createRegistry([runCmdTool, readFileTool]);
  return { root, ext, stateDir, bin, registry };
}

function withPath<T>(bin: string, fn: () => T): T {
  const prev = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prev ?? ""}`;
  try {
    return fn();
  } finally {
    process.env.PATH = prev;
  }
}

function toMsys(winPath: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(winPath);
  if (!m) return winPath.replaceAll("\\", "/");
  return `/${m[1]!.toLowerCase()}/${m[2]!.replaceAll("\\", "/")}`;
}

// c6e39b5722423d2a-t1-gist-0 ev 5595/5734/5780 and da1b674aa9817b99-t1-fold-2 ev 5973/6127/6164:
// run_cmd allowed `find /`, `grep ... /c /d`, `grep ... /etc`, and `cat /c/...` even where read_file refused /c/...
test("run_cmd refuses unbounded filesystem-root traversal (find / and drive roots)", () => {
  const { root, stateDir, bin, registry } = setup();
  withPath(bin, () => {
    const autoOpts = { mode: "build" as const, autoTier: true, projectRoot: root, stateDir, registry };
    const findRoot = check("run_cmd", { command: 'find / -name ".handoff.yaml"' }, autoOpts);
    const grepDrives = check("run_cmd", { command: 'grep -rl "recallValues" /c /d' }, autoOpts);
    expect({ findRoot: findRoot.verdict, grepDrives: grepDrives.verdict }).toEqual({ findRoot: "deny", grepDrives: "deny" });
  });
});

test("run_cmd refuses POSIX /etc and Windows MSYS /c/... critical/state paths", () => {
  const { root, stateDir, bin, registry } = setup();
  withPath(bin, () => {
    const autoOpts = { mode: "build" as const, autoTier: true, projectRoot: root, stateDir, registry };
    const etcV = check("run_cmd", { command: 'grep -rl "ttl_seconds" /etc' }, autoOpts);
    const winV = check("run_cmd", { command: "cat /c/Windows/win.ini" }, autoOpts);
    const stateV = check("run_cmd", { command: `cat ${toMsys(join(stateDir, "harness.json"))}` }, autoOpts);
    expect({ etc: etcV.verdict, win: winV.verdict, state: stateV.verdict }).toEqual({ etc: "deny", win: "deny", state: "deny" });
  });
});

test("run_cmd read-only outside-project operands do not bypass readOutside ask in build/plan modes", () => {
  const { root, ext, stateDir, bin, registry } = setup();
  withPath(bin, () => {
    const outsideFile = join(ext, "outside.txt");
    const buildOpts = { mode: "build" as const, projectRoot: root, stateDir, registry };
    const rfBuild = check("read_file", { path: outsideFile }, buildOpts);
    const rcBuild = check("run_cmd", { command: `cat ${outsideFile}` }, buildOpts);
    const rcPlan = check("run_cmd", { command: `cat ${outsideFile}` }, { ...buildOpts, mode: "plan" as const });
    expect(rfBuild.verdict).toBe("ask");
    expect(rcBuild.verdict).not.toBe("allow");
    expect(rcPlan.verdict).not.toBe("allow");
  });
});
