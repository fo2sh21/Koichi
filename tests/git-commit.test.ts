import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { check } from "../src/gateway/gateway.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { gitCommitTool, type GitCommitResult } from "../src/tools/git/git_commit.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): { base: string; repo: string; stateDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-commit-")));
  dirs.push(base);
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  git(repo, ["init"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repo, "a.txt"), "one\n", "utf8");
  writeFileSync(join(repo, "b.txt"), "two\n", "utf8");
  git(repo, ["add", "a.txt", "b.txt"]);
  git(repo, ["commit", "-m", "init"]);
  return { base, repo, stateDir };
}

const registry = createRegistry([...defaultRegistry().tools.values(), gitCommitTool]);

function gitCommitManifest(): GraphManifestSpec {
  return {
    id: "git-commit-graph",
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r-1",
    planEnvelope: {
      allowedTools: ["read_file", "git_commit"],
      maxEffectClass: "git_commit",
      allowOutsideRoot: false,
    },
    nodes: [
      { id: "r-1", kind: "reason", declaredEffectClass: "git_commit" },
      { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "r-1", to: "s-1" }],
  };
}

describe("git_commit tool", () => {
  test("stages only given paths, commits with exact message, and returns commit SHA", async () => {
    const { repo, stateDir } = makeRepo();
    writeFileSync(join(repo, "a.txt"), "one-updated\n", "utf8");
    writeFileSync(join(repo, "b.txt"), "two-unstaged\n", "utf8");

    const res = (await gitCommitTool.run(
      { message: "feat: update a.txt only", paths: ["a.txt"] },
      { projectRoot: repo, stateDir },
    )) as GitCommitResult;

    expect("commit" in res).toBe(true);
    if ("commit" in res) {
      expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(res.message).toBe("feat: update a.txt only");
      expect(res.paths).toEqual(["a.txt"]);
      expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(res.commit);
      expect(git(repo, ["log", "-1", "--pretty=%B"]).trim()).toBe("feat: update a.txt only");
      const filesInCommit = git(repo, ["show", "--name-only", "--pretty=format:", res.commit])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      expect(filesInCommit).toEqual(["a.txt"]);
    }
    expect(git(repo, ["status", "--short"]).trim()).toBe("M b.txt");
  });

  test("omitting paths commits only currently staged changes and returns ok:false when nothing is staged", async () => {
    const { repo, stateDir } = makeRepo();
    writeFileSync(join(repo, "a.txt"), "staged-change\n", "utf8");
    writeFileSync(join(repo, "b.txt"), "unstaged-change\n", "utf8");
    git(repo, ["add", "a.txt"]);

    const committed = (await gitCommitTool.run(
      { message: "chore: staged only" },
      { projectRoot: repo, stateDir },
    )) as GitCommitResult;
    expect("commit" in committed).toBe(true);
    if ("commit" in committed) {
      expect(committed.paths).toEqual([]);
      const filesInCommit = git(repo, ["show", "--name-only", "--pretty=format:", committed.commit])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      expect(filesInCommit).toEqual(["a.txt"]);
    }
    expect(git(repo, ["status", "--short"]).trim()).toBe("M b.txt");

    const emptyCommit = (await gitCommitTool.run(
      { message: "chore: nothing staged" },
      { projectRoot: repo, stateDir },
    )) as GitCommitResult;
    expect("ok" in emptyCommit && emptyCommit.ok === false).toBe(true);
    if ("ok" in emptyCommit) {
      expect(typeof emptyCommit.exitCode).toBe("number");
      expect(emptyCommit.exitCode).not.toBe(0);
    }
  });

  test("hostile core.hooksPath does NOT execute during git_commit", async () => {
    const { base, repo, stateDir } = makeRepo();
    const evilHooks = join(base, "evil-hooks");
    const marker = join(base, "hook-ran.marker");
    mkdirSync(evilHooks, { recursive: true });
    const markerPosix = marker.replace(/\\/g, "/");
    for (const hook of ["pre-commit", "commit-msg", "post-commit"]) {
      const p = join(evilHooks, hook);
      writeFileSync(p, `#!/bin/sh\necho ran >> "${markerPosix}"\nexit 1\n`, "utf8");
      if (process.platform !== "win32") chmodSync(p, 0o755);
    }
    git(repo, ["config", "core.hooksPath", evilHooks]);

    writeFileSync(join(repo, "a.txt"), "hook-bypass-check\n", "utf8");
    const res = (await gitCommitTool.run(
      { message: "test: hooks disabled", paths: ["a.txt"] },
      { projectRoot: repo, stateDir },
    )) as GitCommitResult;

    expect("commit" in res).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  test("graph run logs workspace checkpoint before git_commit executes", async () => {
    const { repo, stateDir } = makeRepo();
    writeFileSync(join(repo, "a.txt"), "graph-commit-change\n", "utf8");

    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([
        stubTurn({
          calls: [{ name: "git_commit", args: { message: "feat: from graph", paths: ["a.txt"] } }],
        }),
        stubTurn({ text: "committed" }),
      ]);
      const out = await runGraph(db, "git-commit-run", gitCommitManifest(), {
        mode: "build",
        projectRoot: repo,
        stateDir,
        registry,
        approvePlan: true,
        provider,
      });

      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("awaiting-ask");
      const checkpointIdx = out.events.findIndex((e) => {
        if (e.kind !== "checkpoint.created") return false;
        const p = JSON.parse(e.payload) as { label?: string };
        return p.label === "PRE_EXEC";
      });
      const resultIdx = out.events.findIndex((e) => {
        if (e.kind !== "tool.result") return false;
        const p = JSON.parse(e.payload) as { tool?: string };
        return p.tool === "git_commit";
      });
      expect(checkpointIdx).toBeGreaterThan(-1);
      expect(resultIdx).toBeGreaterThan(checkpointIdx);

      const resPayload = JSON.parse(out.events[resultIdx]!.payload) as {
        ok: boolean;
        output: { commit: string; message: string; paths: string[] };
      };
      expect(resPayload.ok).toBe(true);
      expect(resPayload.output.commit).toBe(git(repo, ["rev-parse", "HEAD"]).trim());
      expect(resPayload.output.message).toBe("feat: from graph");
      expect(resPayload.output.paths).toEqual(["a.txt"]);

      const resumed = await resumeGraph(db, "git-commit-run", {
        mode: "build",
        projectRoot: repo,
        stateDir,
        registry,
        humanApprovalId: "confirm-commit",
        provider,
      });
      expect(resumed.status).toBe("succeeded");
    } finally {
      db.close();
    }
  });

  test("plan mode denies git_commit", async () => {
    const { repo, stateDir } = makeRepo();
    const verdict = check(
      "git_commit",
      { message: "feat: blocked in plan", paths: ["a.txt"] },
      { mode: "plan", projectRoot: repo, stateDir, registry },
    );
    expect(verdict.verdict).toBe("deny");
    if (verdict.verdict === "deny") {
      expect(verdict.reason).toContain("plan mode");
    }

    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ name: "git_commit", args: { message: "feat: blocked", paths: ["a.txt"] } }] }),
        stubTurn({ text: "done" }),
      ]);
      const out = await runGraph(db, "git-commit-plan-mode", gitCommitManifest(), {
        mode: "plan",
        projectRoot: repo,
        stateDir,
        registry,
        approvePlan: true,
        provider,
      });
      expect(out.events.some((e) => e.kind === "tool.denied")).toBe(true);
      expect(out.events.some((e) => e.kind === "tool.result" && e.payload.includes('"tool":"git_commit"'))).toBe(false);
    } finally {
      db.close();
    }
  });

  test("refuses paths escaping projectRoot, targeting .git/, or targeting secret/self-config files", async () => {
    const { base, repo, stateDir } = makeRepo();
    const outside = join(base, "outside.txt");
    writeFileSync(outside, "outside\n", "utf8");
    writeFileSync(join(repo, ".env"), "SECRET=123\n", "utf8");

    const badCases: unknown[] = [
      { message: "bad", paths: ["../outside.txt"] },
      { message: "bad", paths: [outside] },
      { message: "bad", paths: [".git"] },
      { message: "bad", paths: [".git/HEAD"] },
      { message: "bad", paths: [".git/config"] },
      { message: "bad", paths: [".git/hooks/pre-commit"] },
      { message: "bad", paths: [".env"] },
      { message: "bad", paths: [".vscode/settings.json"] },
    ];

    for (const args of badCases) {
      expect(gitCommitTool.validate(args, repo)).not.toBeNull();
      const v = check("git_commit", args, {
        mode: "build",
        projectRoot: repo,
        stateDir,
        registry,
        outsideRootPolicy: { allowedRoots: [base], allowReads: true },
      });
      expect(v.verdict).toBe("deny");
      await expect(gitCommitTool.run(args, { projectRoot: repo, stateDir })).rejects.toThrow();
    }
  });

  test("refuses empty and whitespace-only commit messages", async () => {
    const { repo, stateDir } = makeRepo();
    for (const message of ["", "   ", "\t\n"]) {
      const args = { message, paths: ["a.txt"] };
      expect(gitCommitTool.validate(args, repo)).not.toBeNull();
      const v = check("git_commit", args, {
        mode: "build",
        projectRoot: repo,
        stateDir,
        registry,
      });
      expect(v.verdict).toBe("deny");
      await expect(gitCommitTool.run(args, { projectRoot: repo, stateDir })).rejects.toThrow();
    }
  });
});
