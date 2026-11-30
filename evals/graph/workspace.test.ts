import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realRun } from "./repos.ts";
import { cleanupWorkspace, createWorkspace, fingerprintShared } from "./workspace.ts";

function git(dir: string, args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString().slice(0, 300)}`);
  return r.stdout.toString().trim();
}

function makeBase(): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), "wsbase-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@example.invalid"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "app.txt"), "original\n");
  mkdirSync(join(dir, "packages", "x"), { recursive: true });
  writeFileSync(join(dir, "packages", "x", "index.js"), "module.exports = 42;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  mkdirSync(join(dir, "node_modules", "plain"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "plain", "index.js"), "plain\n");
  writeFileSync(join(dir, "node_modules", "sentinel.txt"), "sentinel\n");
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "tool"), "tool\n");
  mkdirSync(join(dir, "node_modules", "@scope"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "@scope", "dep.js"), "dep\n");
  symlinkSync(join(dir, "packages", "x"), join(dir, "node_modules", "@scope", "inner"), "junction");
  return { dir, commit: git(dir, ["rev-parse", "HEAD"]) };
}

function makeTaskDir(patchContent: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "wstask-"));
  if (patchContent !== null) writeFileSync(join(dir, "setup.patch"), patchContent);
  return dir;
}

const PATCH = "diff --git a/app.txt b/app.txt\nindex 0000000000..1111111111 100644\n--- a/app.txt\n+++ b/app.txt\n@@ -1 +1 @@\n-original\n+patched\n";

test("create exports one commit, applies patch, overlays shared dirs", async () => {
  const base = makeBase();
  const taskDir = makeTaskDir(PATCH);
  const ws = await createWorkspace("t", 0, { baseDir: base.dir, commit: base.commit, shared: ["node_modules"], taskDir, run: realRun });
  try {
    expect(git(ws.dir, ["log", "--all", "--oneline"]).split("\n")).toHaveLength(1);
    expect(git(ws.dir, ["show", "HEAD"])).not.toContain("original");
    expect(readFileSync(join(ws.dir, "app.txt"), "utf8").replaceAll("\r\n", "\n")).toBe("patched\n");
    expect(git(ws.dir, ["status", "--porcelain"])).toBe("");
    expect(realpathSync(join(ws.dir, "node_modules", "@scope", "inner"))).toBe(realpathSync(join(ws.dir, "packages", "x")));
    expect(realpathSync(join(ws.dir, "node_modules", "plain"))).toBe(realpathSync(join(base.dir, "node_modules", "plain")));
    expect(readFileSync(join(ws.dir, "node_modules", "sentinel.txt"), "utf8")).toBe("sentinel\n");
    expect(ws.junctions.length).toBeGreaterThan(0);
  } finally {
    const notes = await cleanupWorkspace(ws);
    expect(notes).toEqual([]);
  }
  expect(existsSync(ws.dir)).toBe(false);
  expect(existsSync(join(base.dir, "node_modules", "sentinel.txt"))).toBe(true);
  expect(existsSync(join(base.dir, "node_modules", "plain", "index.js"))).toBe(true);
  expect(existsSync(join(base.dir, "node_modules", ".bin", "tool"))).toBe(true);
  expect(existsSync(join(base.dir, "packages", "x", "index.js"))).toBe(true);
  expect(await cleanupWorkspace(ws)).toEqual([]);
});

test("fingerprint notices a changed shared dir", async () => {
  const base = makeBase();
  const before = fingerprintShared(base.dir, ["node_modules"]);
  writeFileSync(join(base.dir, "node_modules", "added.js"), "new\n");
  const after = fingerprintShared(base.dir, ["node_modules"]);
  expect(after === before).toBe(false);
  expect(fingerprintShared(base.dir, ["node_modules"]) === after).toBe(true);
});

test("tool caches in shared dirs stay private to the workspace", async () => {
  const base = makeBase();
  mkdirSync(join(base.dir, "node_modules", ".vite-temp"), { recursive: true });
  const before = fingerprintShared(base.dir, ["node_modules"]);
  const ws = await createWorkspace("t", 2, { baseDir: base.dir, commit: base.commit, shared: ["node_modules"], taskDir: makeTaskDir(null), run: realRun });
  try {
    writeFileSync(join(ws.dir, "node_modules", ".vite-temp", "x.mjs"), "x\n");
    mkdirSync(join(ws.dir, "node_modules", ".vitest-cache"), { recursive: true });
    expect(existsSync(join(base.dir, "node_modules", ".vite-temp", "x.mjs"))).toBe(false);
  } finally {
    expect(await cleanupWorkspace(ws)).toEqual([]);
  }
  mkdirSync(join(base.dir, "node_modules", ".vitest-cache"), { recursive: true });
  expect(fingerprintShared(base.dir, ["node_modules"])).toBe(before);
});

test("wsSetup and overlays stay out of git status", async () => {
  const base = makeBase();
  const ws = await createWorkspace("t", 1, {
    baseDir: base.dir, commit: base.commit, shared: ["node_modules"], taskDir: makeTaskDir(null),
    wsSetup: [["node", "-e", "require('fs').mkdirSync('.venv',{recursive:true});require('fs').writeFileSync('.venv/marker','x')"]], run: realRun,
  });
  try {
    expect(git(ws.dir, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(ws.dir, ".venv", "marker"))).toBe(true);
  } finally {
    await cleanupWorkspace(ws);
  }
});
