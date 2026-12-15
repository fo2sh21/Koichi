import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { runCli } from "../src/runtime/cli.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Db = ReturnType<typeof openLog>;

const HOOKS = ["pre-commit", "commit-msg", "post-commit", "reference-transaction", "post-index-change", "post-checkout"];

function setup() {
  const base = mkdtempSync(join(tmpdir(), "lma-land-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(base, "gitconfig"),
    GIT_CEILING_DIRECTORIES: base,
  };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "");
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", `core.hooksPath=${join(base, "nohooks")}`, ...args], { cwd: root, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  return { base, root, stateDir, dbPath: join(base, "harness.db"), git };
}

function initRepo(s: ReturnType<typeof setup>) {
  s.git("init", "-q", "-b", "main");
  s.git("config", "user.name", "Land Test");
  s.git("config", "user.email", "land@test.invalid");
  s.git("config", "core.autocrlf", "false");
  writeFileSync(join(s.root, "a.txt"), "base\n");
  writeFileSync(join(s.root, "staged.txt"), "committed\n");
  writeFileSync(join(s.root, "run.sh"), "echo hi\n");
  s.git("add", ".");
  s.git("update-index", "--chmod=+x", "run.sh");
  s.git("commit", "-q", "-m", "init");
  for (const h of HOOKS) {
    writeFileSync(join(s.root, ".git", "hooks", h), `#!/bin/sh\necho ${h} >> "${join(s.base, "marker").replace(/\\/g, "/")}"\n`, { mode: 0o755 });
  }
  writeFileSync(join(s.root, "staged.txt"), "staged by user\n");
  s.git("add", "staged.txt");
}

async function agentWrite(db: Db, runId: string, root: string, stateDir: string, rel: string, content: string) {
  const abs = join(root, rel);
  const out = await writeFileTool.run({ path: rel, content }, { projectRoot: root, abs, stateDir });
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      tool: "write_file",
      ok: true,
      effectClass: "file_write",
      reversibility: "reversible",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      output: { ...(out as Record<string, unknown>), postSha256: sha256Hex(readFileSync(abs)) },
    },
    { actor: "tool" },
  );
}

async function seedRuns(s: ReturnType<typeof setup>) {
  const db = openLog(s.dbPath);
  try {
    startRun(db, "turn1");
    createCheckpoint(db, "turn1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: s.root, stateDir: s.stateDir });
    await agentWrite(db, "turn1", s.root, s.stateDir, "t1.txt", "from turn one\n");
    startRun(db, "turn3");
    createCheckpoint(db, "turn3", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: s.root, stateDir: s.stateDir });
    await agentWrite(db, "turn3", s.root, s.stateDir, "a.txt", "agent\n");
    await agentWrite(db, "turn3", s.root, s.stateDir, "new.txt", "fresh\n");
    await agentWrite(db, "turn3", s.root, s.stateDir, "run.sh", "echo agent\n");
    const target = createCheckpoint(db, "turn3", { registry: defaultRegistry(),
      label: "after",
      projectRoot: s.root,
      stateDir: s.stateDir,
      verifier: { ok: true, kind: "test", command: "bun test" },
    }).checkpointId;
    return target;
  } finally {
    db.close();
  }
}

function flags(s: { root: string; stateDir: string; dbPath: string }): string[] {
  return ["--db", s.dbPath, "--state-dir", s.stateDir, "--project-root", s.root];
}

describe("checkpoint land", () => {
  test("--commit makes a branch from HEAD and leaves HEAD, branch, index, worktree and hooks untouched", async () => {
    const s = setup();
    initRepo(s);
    const id = await seedRuns(s);
    const head = s.git("rev-parse", "HEAD");
    const indexBytes = readFileSync(join(s.root, ".git", "index"));
    const status = s.git("status", "--porcelain=v1", "-uall");

    const res = (await runCli(["checkpoint", "land", String(id), "--commit", "--yes", "--message", "Agent work", ...flags(s)])).output as {
      branch: string;
      commit: string;
      parent: string;
      files: string[];
    };
    expect(res.branch).toBe(`koichi/land-${id}`);
    expect(res.parent).toBe(head);
    expect(res.files).toEqual(["a.txt", "new.txt", "run.sh"]);

    expect(s.git("rev-parse", "HEAD")).toBe(head);
    expect(s.git("symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(readFileSync(join(s.root, ".git", "index")).equals(indexBytes)).toBe(true);
    expect(s.git("status", "--porcelain=v1", "-uall")).toBe(status);
    expect(existsSync(join(s.base, "marker"))).toBe(false);
    expect(readdirSync(join(s.stateDir, "land"))).toEqual([]);

    expect(s.git("rev-parse", `${res.commit}^`)).toBe(head);
    expect(s.git("show", `${res.commit}:a.txt`)).toBe("agent");
    expect(s.git("show", `${res.commit}:new.txt`)).toBe("fresh");
    expect(s.git("show", `${res.commit}:staged.txt`)).toBe("committed");
    expect(s.git("ls-tree", res.commit, "run.sh").split(" ")[0]).toBe("100755");
    expect(s.git("ls-tree", "--name-only", res.commit)).not.toContain("t1.txt");
    const body = s.git("log", "-1", "--format=%B", res.commit);
    expect(body).toContain("Agent work");
    expect(body).toContain("Koichi-Run-Id: turn3");
    expect(body).toContain(`Koichi-Checkpoint-Id: ${id}`);
    expect(body).toContain("Koichi-Verifier: PASS");

    await expect(runCli(["checkpoint", "land", String(id), "--commit", "--yes", ...flags(s)])).rejects.toThrow(/already exists/);
    spawnSync("git", ["update-ref", "refs/heads/control", "HEAD"], {
      cwd: s.root,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(s.base, "gitconfig") },
    });
    expect(readFileSync(join(s.base, "marker"), "utf8")).toContain("reference-transaction");
  });

  test("refuses on disk changes and on HEAD drift unless --force", async () => {
    const s = setup();
    initRepo(s);
    const id = await seedRuns(s);
    writeFileSync(join(s.root, "new.txt"), "user changed it\n");
    await expect(runCli(["checkpoint", "land", String(id), "--commit", "--yes", ...flags(s)])).rejects.toThrow(/changed on disk.*new\.txt/);
    writeFileSync(join(s.root, "new.txt"), "fresh\n");

    writeFileSync(join(s.root, "a.txt"), "user commit\n");
    s.git("commit", "-q", "-m", "user moved on", "--", "a.txt");
    writeFileSync(join(s.root, "a.txt"), "agent\n");
    await expect(runCli(["checkpoint", "land", String(id), "--commit", "--yes", ...flags(s)])).rejects.toThrow(/HEAD differs.*a\.txt/);
    const forced = (await runCli(["checkpoint", "land", String(id), "--commit", "--yes", "--force", ...flags(s)])).output as {
      commit: string;
      forced: { conflicts: string[] };
    };
    expect(forced.forced.conflicts).toEqual(["a.txt"]);
    expect(s.git("show", `${forced.commit}:a.txt`)).toBe("agent");
  });

  test("--patch writes base-to-checkpoint changes; no repo and unborn HEAD refuse --commit", async () => {
    const s = setup();
    const id = await seedRuns(s);
    const file = join(s.base, "land.diff");
    const out = (await runCli(["checkpoint", "land", String(id), "--patch", file, ...flags(s)])).output as { files: string[] };
    expect(out.files).toEqual(["a.txt", "new.txt", "run.sh"]);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("+agent\n");
    expect(text).not.toContain("t1.txt");
    await expect(runCli(["checkpoint", "land", String(id), "--commit", "--yes", ...flags(s)])).rejects.toThrow(/not inside a git repository/);
    s.git("init", "-q", "-b", "main");
    await expect(runCli(["checkpoint", "land", String(id), "--commit", "--yes", ...flags(s)])).rejects.toThrow(/unborn HEAD/);
  });

  test("with core.autocrlf=true a CRLF workspace lands as LF blobs without a false HEAD conflict", async () => {
    const s = setup();
    s.git("init", "-q", "-b", "main");
    s.git("config", "user.name", "Land Test");
    s.git("config", "user.email", "land@test.invalid");
    s.git("config", "core.autocrlf", "true");
    writeFileSync(join(s.root, "a.txt"), "one\r\ntwo\r\n");
    s.git("add", ".");
    s.git("commit", "-q", "-m", "init");
    const db = openLog(s.dbPath);
    let id: number;
    try {
      startRun(db, "r");
      createCheckpoint(db, "r", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: s.root, stateDir: s.stateDir });
      await agentWrite(db, "r", s.root, s.stateDir, "a.txt", "one\r\nTWO\r\n");
      id = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "after", projectRoot: s.root, stateDir: s.stateDir }).checkpointId;
    } finally {
      db.close();
    }
    const res = (await runCli(["checkpoint", "land", String(id), "--commit", "--yes", ...flags(s)])).output as { commit: string };
    expect(s.git("cat-file", "-p", `${res.commit}:a.txt`)).toBe("one\nTWO");
    expect(s.git("ls-files", "--eol", "a.txt")).toContain("i/lf");
  });
});
