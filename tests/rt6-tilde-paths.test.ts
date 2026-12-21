import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import type { CheckOptions } from "../src/gateway/chain-types.ts";
import { resolveInAllowedRoots, resolveInRoot } from "../src/tools/paths.ts";
import { unscrubHomeDir } from "../src/tools/home-path.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

let prevHome: string | undefined;
let prevUserProfile: string | undefined;
let prevConfig: string | undefined;
let fakeHome = "";
let base = "";
let proj = "";
let stateDir = "";
let scratch = "";
let outside = "";
let secretFile = "";
let secretDir = "";
let envFile = "";
let db: ReturnType<typeof openLog>;

const relToHome = (abs: string, sepChar: "/" | "\\" = "\\") =>
  `~${abs.slice(fakeHome.length).replaceAll("\\", sepChar).replaceAll("/", sepChar)}`;

beforeAll(() => {
  prevHome = process.env.HOME;
  prevUserProfile = process.env.USERPROFILE;
  prevConfig = process.env.KOICHI_USER_CONFIG;

  fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "rt6-tilde-home-")));
  base = realpathSync(mkdtempSync(join(tmpdir(), "rt6-tilde-base-")));
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.KOICHI_USER_CONFIG = join(fakeHome, "koichi-test-config.json");

  proj = join(base, "proj");
  stateDir = join(base, "state");
  scratch = join(fakeHome, "AppData", "Local", "Temp", "sess-1");
  outside = join(fakeHome, "outside-dir");
  secretDir = join(fakeHome, ".ssh");
  secretFile = join(secretDir, "id_rsa");
  envFile = join(fakeHome, ".env");

  mkdirSync(proj, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(join(scratch, "note.txt"), "hello-scratch\n");
  writeFileSync(join(outside, "ext.txt"), "hello-outside\n");
  writeFileSync(secretFile, "not-a-real-key\n");
  writeFileSync(envFile, "DEMO_KEY=placeholder\n");

  db = openLog(":memory:");
  startRun(db, "rt6-tilde");
});

afterAll(() => {
  try { db.close(); } catch {}
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  if (prevConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevConfig;
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true });
  if (base) rmSync(base, { recursive: true, force: true });
});

function checkOpts(outsideRootPolicy?: CheckOptions["outsideRootPolicy"]): CheckOptions {
  return {
    mode: "build",
    projectRoot: proj,
    stateDir,
    outsideRootPolicy,
    db,
    runId: "rt6-tilde",
    registry: defaultRegistry(),
  };
}

describe("rt6 tilde expansion in tool paths", () => {
  test("read_file reads a tilde path inside a scratch allowed root with / and \\", async () => {
    const file = join(scratch, "note.txt");
    for (const sepChar of ["/", "\\"] as const) {
      const tp = relToHome(file, sepChar);
      const r = readFileTool.resolve!({ path: tp }, proj, { allowedRoots: [scratch], stateDir }) as Record<string, unknown>;
      expect(r["reason"]).toBeUndefined();
      expect(r["abs"]).toBe(file);
      const out = (await readFileTool.run({ path: tp }, { projectRoot: proj, allowedRoots: [scratch], stateDir })) as { abs: string; content: string };
      expect(out.abs).toBe(file);
      expect(out.content).toBe("hello-scratch\n");
    }
  });

  test("write_file writes a tilde path inside a scratch allowed root", async () => {
    const target = join(scratch, "written.txt");
    const tp = relToHome(target, "\\");
    const r = writeFileTool.resolve!({ path: tp, content: "saved\n" }, proj, { allowedRoots: [scratch], stateDir }) as Record<string, unknown>;
    expect(r["reason"]).toBeUndefined();
    expect(r["abs"]).toBe(target);
    const out = (await writeFileTool.run({ path: tp, content: "saved\n" }, { projectRoot: proj, allowedRoots: [scratch], stateDir })) as { abs: string };
    expect(out.abs).toBe(target);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("saved\n");
  });

  test("run_cmd accepts a tilde cwd inside a scratch allowed root and runs there", async () => {
    const tp = relToHome(scratch, "\\");
    const r = runCmdTool.resolve!({ command: "node -e \"console.log(process.cwd())\"", cwd: tp }, proj, { allowedRoots: [scratch], stateDir }) as Record<string, unknown>;
    expect(r["reason"]).toBeUndefined();
    expect(r["abs"]).toBe(scratch);
    const v = check("run_cmd", { command: "git status", cwd: tp }, checkOpts({ allowedRoots: [scratch], projectRoots: [scratch] }));
    expect(v.verdict).toBe("allow");
    const out = (await runCmdTool.run(
      { command: "node -e \"console.log(require('node:fs').existsSync('note.txt') + ':' + process.cwd().split(require('node:path').sep).slice(-1)[0])\"", cwd: tp },
      { projectRoot: proj, allowedRoots: [scratch], scratchDir: scratch, stateDir },
    )) as { exitCode: number | null; output: string };
    expect(out.exitCode).toBe(0);
    expect(out.output.trim()).toBe("true:sess-1");
  });

  test("tilde paths to secret files and directories are still refused", () => {
    const opts = { allowedRoots: [fakeHome], stateDir, autoTier: true };
    for (const p of [secretFile, envFile]) {
      const tp = relToHome(p, "/");
      expect(readFileTool.resolve!({ path: tp }, proj, opts)).toHaveProperty("reason");
      expect(writeFileTool.resolve!({ path: tp, content: "x" }, proj, opts)).toHaveProperty("reason");
    }
    const sshTilde = relToHome(secretDir, "\\");
    const cwdRes = runCmdTool.resolve!({ command: "git status", cwd: sshTilde }, proj, opts) as Record<string, unknown>;
    expect(typeof cwdRes["reason"]).toBe("string");
    const sshCheck = check("read_file", { path: relToHome(secretFile, "\\") }, checkOpts({ allowedRoots: [fakeHome] }));
    expect(sshCheck.verdict).toBe("deny");
  });

  test("tilde paths outside allowed roots are refused or asked exactly like their full form", () => {
    const fullFile = join(outside, "ext.txt");
    const tildeFile = relToHome(fullFile, "/");
    const fullCwd = outside;
    const tildeCwd = relToHome(fullCwd, "\\");

    expect(resolveInAllowedRoots(proj, [], tildeFile)).toEqual(resolveInAllowedRoots(proj, [], fullFile));
    expect(resolveInRoot(proj, tildeFile)).toEqual(resolveInRoot(proj, fullFile));

    const opts = checkOpts({ allowedRoots: [scratch], projectRoots: [scratch] });
    expect(check("read_file", { path: tildeFile }, opts).verdict).toBe(check("read_file", { path: fullFile }, opts).verdict);
    expect(check("write_file", { path: tildeFile, content: "x" }, opts).verdict).toBe(check("write_file", { path: fullFile, content: "x" }, opts).verdict);
    expect(check("run_cmd", { command: "git status", cwd: tildeCwd }, opts).verdict).toBe(
      check("run_cmd", { command: "git status", cwd: fullCwd }, opts).verdict,
    );
    expect(classifyCommand("git status", { projectRoot: proj, cwd: tildeCwd, extraRoots: [scratch] }).outsideWrite).toBe(
      classifyCommand("git status", { projectRoot: proj, cwd: fullCwd, extraRoots: [scratch] }).outsideWrite,
    );
  });

  test("~user and inner tildes are not expanded", () => {
    expect(unscrubHomeDir("~otheruser/file.txt")).toBe("~otheruser/file.txt");
    expect(unscrubHomeDir("~otheruser\\file.txt")).toBe("~otheruser\\file.txt");
    expect(unscrubHomeDir("sub/~/file.txt")).toBe("sub/~/file.txt");
    const r = resolveInAllowedRoots(proj, [], "~otheruser/file.txt");
    expect(r).toMatchObject({ status: "missing", inProjectRoot: true, candidateAbs: join(proj, "~otheruser", "file.txt") });
    expect(classifyCommand("node --version", { projectRoot: proj, cwd: "~otheruser/sub" }).outsideWrite).toBe(false);
  });
});
