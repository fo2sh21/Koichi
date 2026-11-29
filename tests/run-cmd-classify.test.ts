import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { argHash, recordGrant } from "../src/gateway/grants.ts";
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

function scratch(): { root: string; ext: string; bin: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-classify-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const name of ["git", "bun", "curl", "npx", "node", "tar", "rsync", "gh"]) {
    writeFileSync(join(bin, process.platform === "win32" ? `${name}.exe` : name), "stub");
  }
  return { root, ext, bin };
}

const ctx = (root: string, cwd?: string) => (cwd === undefined ? { projectRoot: root } : { projectRoot: root, cwd });

describe("classifyCommand table", () => {
  test("read-only commands", () => {
    const { root } = scratch();
    for (const cmd of [
      "git status",
      "git log --oneline",
      "git diff HEAD",
      "git show abc",
      "git blame file",
      "git ls-files",
      "git rev-parse HEAD",
      "git grep foo",
      "git branch",
      "git branch --list",
      "rg foo",
      "grep foo bar",
      "ls -la",
      "cat f",
      "find . -name x",
      "curl --version",
      "git --version",
      "tsc --noEmit",
      "bun x tsc --noEmit",
      "node --version",
    ]) {
      const c = classifyCommand(cmd, ctx(root));
      expect([cmd, c.effectClass, c.readOnly]).toEqual([cmd, "process_spawn", true]);
    }
  });

  test("writes without project-code or network stay default", () => {
    const { root } = scratch();
    for (const cmd of ["find . -delete", "tsc", "biome check .", "rsync -av a b", "tar -xvf a.tar"]) {
      const c = classifyCommand(cmd, ctx(root));
      expect([cmd, c]).toEqual([cmd, expect.objectContaining({ effectClass: "process_spawn", readOnly: false, runsProjectCode: false })]);
    }
  });

  test("publish, push and send", () => {
    const { root } = scratch();
    for (const cmd of [
      "git push",
      "gh pr list",
      "npm publish",
      "bun publish",
      "vercel --prod",
      "wrangler deploy",
      "firebase deploy",
      "ssh host",
      "rsync -av src host:dst",
    ]) {
      expect(classifyCommand(cmd, ctx(root)).effectClass).toBe("external_service");
    }
  });

  test("network calls", () => {
    const { root } = scratch();
    for (const cmd of ["curl https://example.com", "wget https://example.com", "Invoke-WebRequest https://example.com"]) {
      const c = classifyCommand(cmd, ctx(root));
      expect(c.effectClass).toBe("network_call");
      expect(c.readOnly).toBe(false);
    }
  });

  test("opaque executors and eval flags", () => {
    const { root } = scratch();
    for (const cmd of [
      "npx tsc --noEmit",
      "bunx tsc --noEmit",
      "bun x eslint .",
      "npm exec tsc --noEmit",
      "powershell -c Get-Date",
      "pwsh script.ps1",
      "cmd /c dir",
      "bash run.sh",
      "node -e 1",
      "node --eval=1",
      "bun -e 1",
      "python -c 1",
      "sudo ls",
      "git status | npx foo",
      "ls > out.txt",
    ]) {
      expect([cmd, classifyCommand(cmd, ctx(root)).effectClass]).toEqual([cmd, "opaque"]);
    }
  });

  test("project-code runners", () => {
    const { root } = scratch();
    for (const cmd of [
      "bun test",
      "bun run dev",
      "bun app.ts",
      "npm test",
      "npm run build",
      "npm start",
      "pnpm test",
      "yarn run build",
      "node server.js",
      "python app.py",
      "pytest",
      "make",
      "cargo test",
      "go build ./...",
      "git commit -m x",
      "git pull",
      "vitest",
    ]) {
      const c = classifyCommand(cmd, ctx(root));
      expect([cmd, c.runsProjectCode, c.effectClass]).toEqual([cmd, true, "process_spawn"]);
    }
    expect(classifyCommand("biome check .", ctx(root))).toEqual(
      expect.objectContaining({ runsProjectCode: false }),
    );
  });

  test("strictest stage wins across a pipe", () => {
    const { root } = scratch();
    const c = classifyCommand("git status | curl https://example.com", ctx(root));
    expect(c.effectClass).toBe("network_call");
    expect(c.readOnly).toBe(false);
    expect(c.grantKey).toBe("run_cmd:curl");
  });

  test("grant keys use the arity table", () => {
    const { root } = scratch();
    expect(classifyCommand("git status", ctx(root))).toEqual(expect.objectContaining({ grantKey: "run_cmd:git status" }));
    expect(classifyCommand("curl https://x", ctx(root))).toEqual(expect.objectContaining({ grantKey: "run_cmd:curl" }));
    expect(classifyCommand("docker ps -a", ctx(root))).toEqual(expect.objectContaining({ grantKey: "run_cmd:docker ps" }));
    expect(classifyCommand("go test ./...", ctx(root))).toEqual(expect.objectContaining({ grantKey: "run_cmd:go test" }));
    expect(classifyCommand("ls > o", ctx(root))).toEqual(expect.objectContaining({ effectClass: "opaque" }));
  });

  test("outsideWrite from cwd, output flags and git dir flags", () => {
    const { root, ext } = scratch();
    expect(classifyCommand("git status", ctx(root, ext)).outsideWrite).toBe(true);
    expect(classifyCommand("git status", ctx(root, root)).outsideWrite).toBe(false);
    expect(classifyCommand("git status", ctx(root)).outsideWrite).toBe(false);
    expect(classifyCommand("tar -cf ../x.tar .", ctx(root)).outsideWrite).toBe(true);
    expect(classifyCommand("curl -o ../x https://e.com", ctx(root)).outsideWrite).toBe(true);
    expect(classifyCommand("curl --output=../x https://e.com", ctx(root)).outsideWrite).toBe(true);
    expect(classifyCommand("curl -o out/x https://e.com", ctx(root)).outsideWrite).toBe(false);
    expect(classifyCommand(`git -C ${ext} status`, ctx(root)).outsideWrite).toBe(true);
    expect(classifyCommand(`git --git-dir=${ext} status`, ctx(root)).outsideWrite).toBe(true);
    expect(classifyCommand("git -C . status", ctx(root)).outsideWrite).toBe(false);
  });
});

describe("run_cmd through check()", () => {
  function withPath<T>(bin: string, fn: () => T): T {
    const saved = process.env.PATH;
    process.env.PATH = [bin, saved ?? ""].join(delimiter);
    try {
      return fn();
    } finally {
      process.env.PATH = saved;
    }
  }

  function setup() {
    const { root, ext, bin } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const registry = createRegistry([runCmdTool]);
    const opts = { mode: "build" as const, projectRoot: root, db, runId: "r", registry };
    return { root, ext, bin, db, registry, opts };
  }

  test("an in-project bun test is allowed in build mode", () => {
    const { root, bin, db, opts } = setup();
    try {
      withPath(bin, () => {
        const v = check("run_cmd", { command: "bun test" }, opts);
        expect(v.verdict).toBe("allow");
        expect(v.classification).toEqual(
          expect.objectContaining({ effectClass: "process_spawn", runsProjectCode: true, outsideWrite: false }),
        );
        expect(root.length).toBeGreaterThan(0);
      });
    } finally {
      db.close();
    }
  });

  test("git push is denied in run_cmd with a hint", () => {
    const { bin, db, opts } = setup();
    try {
      withPath(bin, () => {
        const v = check("run_cmd", { command: "git push" }, opts);
        expect(v.verdict).toBe("deny");
        if (v.verdict === "deny") {
          expect(v.reason).toContain("ask the user");
        }
      });
    } finally {
      db.close();
    }
  });

  test("an outsideWrite command asks outside_root, needs an exact grant, and passes under allow-all", () => {
    const { ext, bin, db, registry, opts } = setup();
    try {
      withPath(bin, () => {
        const args = { command: `tar -cf ${ext}/out.tar .` };
        const asked = check("run_cmd", args, opts);
        expect(asked.verdict).toBe("ask");
        expect(asked.askScope).toBe("outside_root");
        const grantKey = asked.classification!.grantKey;
        expect(grantKey).toBe("run_cmd:tar");
        recordGrant(db, "r", { scope: "run", tool: "run_cmd", grantKey, taint: false, registryVersion: registry.version }, "user");
        expect(check("run_cmd", args, opts).verdict).toBe("ask");
        recordGrant(
          db,
          "r",
          { scope: "once", tool: "run_cmd", grantKey, argHash: argHash("run_cmd", args), taint: false, registryVersion: registry.version },
          "user",
        );
        const allowed = check("run_cmd", args, opts);
        expect(allowed.verdict).toBe("allow");
        expect(typeof allowed.grantEventId).toBe("number");
        const wide = check("run_cmd", args, { ...opts, alwaysAllow: true, outsideRootPolicy: { allowedRoots: [] } });
        expect(wide.verdict).toBe("allow");
      });
    } finally {
      db.close();
    }
  });

  test("git status is allowed in plan mode and bun test is denied in plan mode", () => {
    const { bin, db, opts } = setup();
    try {
      withPath(bin, () => {
        const plan = { ...opts, mode: "plan" as const };
        expect(check("run_cmd", { command: "git status" }, plan).verdict).toBe("allow");
        const denied = check("run_cmd", { command: "bun test" }, plan);
        expect(denied.verdict).toBe("deny");
        expect(denied.grantEventId).toBeUndefined();
      });
    } finally {
      db.close();
    }
  });

  test("unresolvable executables, builtins and separators are denied in resolve; an outside cwd asks", () => {
    const { ext, bin, db, opts } = setup();
    try {
      withPath(bin, () => {
        expect(check("run_cmd", { command: "no-such-tool-zzz" }, opts)).toEqual(
          expect.objectContaining({ verdict: "deny", reason: "command not found: no-such-tool-zzz" }),
        );
        expect(check("run_cmd", { command: "echo hi" }, opts).verdict).toBe("deny");
        expect(check("run_cmd", { command: "./run.sh" }, opts).reason).toContain("bun run <script>");
        expect(check("run_cmd", { command: "git status", cwd: ext }, { ...opts, outsideRootPolicy: { allowedRoots: [] } })).toEqual(
          expect.objectContaining({ verdict: "ask", askScope: "outside_root" }),
        );
      });
    } finally {
      db.close();
    }
  });
});

describe("read-only hardening", () => {
  const ro = (cmd: string) => classifyCommand(cmd, { projectRoot: tmpdir() }).readOnly;
  test("options that run code or write files are not read-only", () => {
    expect(ro("node evil.js --version")).toBe(false);
    expect(ro("git -c core.fsmonitor=x status")).toBe(false);
    expect(classifyCommand("git -c core.fsmonitor=x status", { projectRoot: tmpdir() }).effectClass).toBe("opaque");
    expect(ro("rg --pre sh foo")).toBe(false);
    expect(ro("sort -o out.txt in.txt")).toBe(false);
    expect(ro("git grep -Ovim foo")).toBe(false);
    expect(ro("find . -fprint out.txt")).toBe(false);
    expect(ro("git diff --output=x.patch")).toBe(false);
  });
  test("read-only forms stay read-only", () => {
    expect(ro("rg -o foo")).toBe(true);
    expect(ro("git --version")).toBe(true);
    expect(ro("git branch -v")).toBe(true);
    expect(ro("git commit -c HEAD")).toBe(false);
  });
  test("installs and bun scripts run project code", () => {
    const rpc = (cmd: string) => classifyCommand(cmd, { projectRoot: tmpdir() }).runsProjectCode;
    expect(rpc("npm install")).toBe(true);
    expect(rpc("bun i")).toBe(true);
    expect(rpc("bun dev")).toBe(true);
    expect(rpc("bun pm ls")).toBe(false);
  });
});
