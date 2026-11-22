import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCommitTool, type GitCommitResult } from "../src/tools/git/git_commit.ts";
import { hardenGitArgs } from "../src/tools/git/hardened.ts";
import type { BgReadResult, BgStartResult } from "../src/tools/run_cmd/background.ts";
import type { RunCmdResult } from "../src/tools/run_cmd/exec.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function sh(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", input });
}

function fwd(p: string): string {
  return p.replace(/\\/g, "/");
}

function gone(p: string): boolean {
  return !existsSync(p);
}

interface Hostile {
  base: string;
  repo: string;
  stateDir: string;
  cleanMarker: string;
  procMarker: string;
  textMarker: string;
  gpgMarker: string;
}

function makeHostile(): Hostile {
  const tag = randomBytes(4).toString("hex");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-drivers-")));
  dirs.push(base);
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const clean = `flt${tag}`;
  const proc = `prc${tag}`;
  const txc = `txc${tag}`;
  const cleanMarker = join(base, "marker-clean");
  const procMarker = join(base, "marker-proc");
  const textMarker = join(base, "marker-text");
  const gpgMarker = join(base, "marker-gpg");
  sh(repo, ["init", "-q"]);
  sh(repo, ["config", "user.name", "Driver Test"]);
  sh(repo, ["config", "user.email", "driver-test@example.com"]);
  writeFileSync(join(repo, "a.txt"), "one\n", "utf8");
  writeFileSync(join(repo, "f.dat"), "payload\n", "utf8");
  writeFileSync(join(repo, "blob.bin"), "binary-ish\n", "utf8");
  writeFileSync(
    join(repo, ".gitattributes"),
    `*.txt filter=${clean}\n*.dat filter=${proc}\n*.bin diff=${txc}\n`,
    "utf8",
  );
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "setup"]);
  sh(repo, ["config", `filter.${clean}.clean`, `touch ${fwd(cleanMarker)}; cat`]);
  sh(repo, ["config", `filter.${proc}.process`, `touch ${fwd(procMarker)}`]);
  sh(repo, ["config", `diff.${txc}.textconv`, `touch ${fwd(textMarker)}; cat`]);
  const gpgScript = join(base, "gpgscript.sh");
  writeFileSync(gpgScript, `#!/bin/sh\ntouch ${fwd(gpgMarker)}\nexit 0\n`, "utf8");
  try {
    chmodSync(gpgScript, 0o755);
  } catch {}
  sh(repo, ["config", "gpg.program", fwd(gpgScript)]);
  sh(repo, ["config", "log.showSignature", "true"]);
  sh(repo, ["config", "commit.gpgsign", "true"]);
  const tree = sh(repo, ["write-tree"]).trim();
  const parent = sh(repo, ["rev-parse", "HEAD"]).trim();
  const raw =
    `tree ${tree}\nparent ${parent}\n` +
    "author Driver Test <driver-test@example.com> 0 +0000\n" +
    "committer Driver Test <driver-test@example.com> 0 +0000\n" +
    "gpgsig -----BEGIN PGP SIGNATURE-----\n dummy\n -----END PGP SIGNATURE-----\n\nsigned setup\n";
  const sig = sh(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], raw).trim();
  sh(repo, ["update-ref", "HEAD", sig]);
  return { base, repo, stateDir, cleanMarker, procMarker, textMarker, gpgMarker };
}

function run(command: string, h: Hostile): Promise<RunCmdResult> {
  return runCmdTool.run(
    { command, timeoutSeconds: 60 },
    { projectRoot: h.repo, stateDir: h.stateDir },
  ) as Promise<RunCmdResult>;
}

describe("hostile git driver neutralization", () => {
  test("filter clean and process drivers do not run on status or diff", async () => {
    const h = makeHostile();
    writeFileSync(join(h.repo, "a.txt"), "one\ntwo\n", "utf8");
    writeFileSync(join(h.repo, "f.dat"), "payload\nmore\n", "utf8");
    const st = await run("git status --short", h);
    expect(st.exitCode).toBe(0);
    expect(st.output).toContain("a.txt");
    const df = await run("git diff --stat", h);
    expect(df.exitCode).toBe(0);
    expect(gone(h.cleanMarker)).toBe(true);
    expect(gone(h.procMarker)).toBe(true);
  });

  test("textconv driver does not run on blame", async () => {
    const h = makeHostile();
    const bl = await run("git blame blob.bin", h);
    expect(gone(h.textMarker)).toBe(true);
    expect(bl.exitCode).not.toBe(0);
  });

  test("gpg program does not run on log, show, or explicit show-signature", async () => {
    const h = makeHostile();
    const lg = await run("git log -1", h);
    expect(lg.exitCode).toBe(0);
    const sw = await run("git show -s HEAD", h);
    expect(sw.exitCode).toBe(0);
    await run("git log -1 --show-signature", h);
    expect(gone(h.gpgMarker)).toBe(true);
  });

  test("git_commit does not run clean or signature drivers", async () => {
    const h = makeHostile();
    writeFileSync(join(h.repo, "a.txt"), "one\ntwo\nthree\n", "utf8");
    const res = (await gitCommitTool.run(
      { message: "change a", paths: ["a.txt"] },
      { projectRoot: h.repo, stateDir: h.stateDir },
    )) as GitCommitResult;
    expect("commit" in res).toBe(true);
    expect(gone(h.cleanMarker)).toBe(true);
    expect(gone(h.gpgMarker)).toBe(true);
  });

  test("driver keys that cannot be neutralized refuse the call", async () => {
    const h = makeHostile();
    const oddMarker = join(h.base, "marker-odd");
    writeFileSync(join(h.repo, ".git", "config"), `[filter "odd=name"]\nclean = touch ${fwd(oddMarker)}\n`, {
      flag: "a",
    });
    await expect(run("git status --short", h)).rejects.toThrow(/un-neutralizable/);
    expect(gone(oddMarker)).toBe(true);
  });
});

describe("background run parity", () => {
  test("background git runs reuse the same hardened args and env", async () => {
    const h = makeHostile();
    writeFileSync(join(h.repo, "a.txt"), "one\ntwo\n", "utf8");
    writeFileSync(join(h.repo, "f.dat"), "payload\nmore\n", "utf8");
    const runId = `drivers-bg-${randomBytes(4).toString("hex")}`;
    const ctx = { projectRoot: h.repo, stateDir: h.stateDir, runId };
    const started = (await runCmdTool.run(
      { command: "git diff --stat", background: "run", timeoutSeconds: 60 },
      ctx,
    )) as BgStartResult;
    let read: BgReadResult | undefined;
    for (let i = 0; i < 200; i++) {
      const r = (await runCmdTool.run({ readHandle: started.handle }, ctx)) as BgReadResult;
      if (!r.alive) {
        read = r;
        break;
      }
      await Bun.sleep(25);
    }
    expect(read).toBeDefined();
    expect(read!.exitCode).toBe(0);
    expect(read!.output).toContain("a.txt");
    expect(gone(h.cleanMarker)).toBe(true);
    expect(gone(h.procMarker)).toBe(true);
    expect(gone(h.gpgMarker)).toBe(true);
  });
});

describe("hardenGitArgs driver overrides", () => {
  test("pins and overrides come before user args", () => {
    const args = hardenGitArgs(["log", "--oneline"], "hooks", ["diff.foo.textconv="]);
    expect(args).toContain("log.showSignature=false");
    expect(args).toContain("commit.gpgsign=false");
    expect(args).toContain("gpg.program=");
    const atLog = args.indexOf("log");
    expect(atLog).toBeGreaterThan(-1);
    expect(args.slice(0, atLog)).toContain("diff.foo.textconv=");
    expect(args.slice(atLog + 1)).toContain("--no-textconv");
  });

  test("unsafe driver overrides are refused", () => {
    expect(() => hardenGitArgs(["status"], "hooks", ["filter.a.clean=touch x"])).toThrow(/refusing/);
    expect(() => hardenGitArgs(["status"], "hooks", ["filter.a.clean"])).toThrow(/refusing/);
    expect(() => hardenGitArgs(["status"], "hooks", ["diff.a.textconv=\n"])).toThrow(/refusing/);
  });
});
