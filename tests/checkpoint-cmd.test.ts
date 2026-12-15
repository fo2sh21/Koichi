import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lma-ckptcmd-"));
  dirs.push(base);
  const root = join(base, "proj");
  const other = join(base, "other");
  const stateDir = join(base, "state");
  for (const d of [root, other, stateDir]) mkdirSync(d);
  return { base, root, other, stateDir, dbPath: join(base, "harness.db") };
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

function flags(s: { root: string; stateDir: string; dbPath: string }, root = s.root): string[] {
  return ["--db", s.dbPath, "--state-dir", s.stateDir, "--project-root", root];
}

async function seed() {
  const s = scratch();
  writeFileSync(join(s.root, "a.txt"), "one\r\ntwo\r\n");
  writeFileSync(join(s.root, "tail.txt"), "no newline");
  writeFileSync(join(s.root, "bin.dat"), Buffer.from([0, 1, 2]));
  writeFileSync(join(s.other, "x.txt"), "x");
  const db = openLog(s.dbPath);
  try {
    startRun(db, "r1");
    const c1 = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: s.root, stateDir: s.stateDir }).checkpointId;
    await agentWrite(db, "r1", s.root, s.stateDir, "a.txt", "one\r\nTWO\r\nthree\r\n");
    await agentWrite(db, "r1", s.root, s.stateDir, "tail.txt", "no newline, edited");
    await agentWrite(db, "r1", s.root, s.stateDir, "new.txt", "fresh\n");
    writeFileSync(join(s.root, "bin.dat"), Buffer.from([0, 9, 9]));
    const c2 = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "after", projectRoot: s.root, stateDir: s.stateDir }).checkpointId;
    writeFileSync(join(s.root, "a.txt"), "user edit\n");
    const c3 = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "ext", trigger: "EXTERNAL_USER_EDIT", projectRoot: s.root, stateDir: s.stateDir }).checkpointId;
    const c4 = createCheckpoint(db, "r1", { registry: defaultRegistry(),
      label: "verified",
      projectRoot: s.root,
      stateDir: s.stateDir,
      verifier: { ok: true, kind: "test", command: "bun test" },
    }).checkpointId;
    startRun(db, "r2");
    const foreign = createCheckpoint(db, "r2", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: s.other, stateDir: s.stateDir }).checkpointId;
    return { s, c1, c2, c3, c4, foreign };
  } finally {
    db.close();
  }
}

describe("checkpoint command", () => {
  test("list, show, pin and the project check", async () => {
    const { s, c1, c3, c4, foreign } = await seed();
    const listed = (await runCli(["checkpoint", "list", ...flags(s)])).output as { checkpointId: number; verifiedAt?: { checkpointId: number } }[];
    expect(listed.map((r) => r.checkpointId)).toEqual([c1, c1 + 1, c3, c4]);
    expect(listed.find((r) => r.checkpointId === c3)!.verifiedAt!.checkpointId).toBe(c4);
    const shown = (await runCli(["checkpoint", "show", String(c3), ...flags(s)])).output as Record<string, unknown>;
    expect(shown["fileCount"]).toBe(4);
    expect((shown["sameTreeVerified"] as { checkpointId: number; command: string }[])[0]).toMatchObject({ checkpointId: c4, ok: true, command: "bun test" });
    await expect(runCli(["checkpoint", "show", String(foreign), ...flags(s)])).rejects.toThrow(/another project/);
    await expect(runCli(["checkpoint", "pin", String(foreign), ...flags(s)])).rejects.toThrow(/another project/);
    expect((await runCli(["checkpoint", "pin", String(c1), ...flags(s)])).output).toEqual({ checkpointId: c1, pinned: true });
    const db = openLog(s.dbPath);
    expect((db.query("SELECT pinned FROM checkpoints WHERE id = ?").get(c1) as { pinned: number }).pinned).toBe(1);
    db.close();
    expect((await runCli(["checkpoint", "unpin", String(c1), ...flags(s)])).output).toEqual({ checkpointId: c1, pinned: false });
    const legacy = await runCli(["checkpoint", "r1", "--label", "manual", ...flags(s)]);
    expect((legacy.output as { checkpointId: number }).checkpointId).toBeGreaterThan(foreign);
  });

  test("diff between checkpoints and against disk; the patch applies byte for byte", async () => {
    const { s, c1, c2 } = await seed();
    const d = (await runCli(["checkpoint", "diff", String(c1), String(c2), ...flags(s)])).output as { files: { path: string; change: string }[] };
    expect(d.files).toEqual([
      { path: "a.txt", change: "modified" },
      { path: "bin.dat", change: "modified" },
      { path: "new.txt", change: "added" },
      { path: "tail.txt", change: "modified" },
    ]);
    const disk = (await runCli(["checkpoint", "diff", String(c2), ...flags(s)])).output as { to: string; files: { path: string }[] };
    expect(disk.to).toBe("disk");
    expect(disk.files.map((f) => f.path)).toEqual(["a.txt"]);

    const patch = join(s.base, "p.diff");
    const res = (await runCli(["checkpoint", "diff", String(c1), String(c2), "--patch", patch, ...flags(s)])).output as {
      files: string[];
      notInPatch: { path: string; reason: string }[];
    };
    expect(res.notInPatch).toEqual([{ path: "bin.dat", reason: "binary" }]);
    const apply = join(s.base, "apply");
    mkdirSync(apply);
    writeFileSync(join(apply, "a.txt"), "one\r\ntwo\r\n");
    writeFileSync(join(apply, "tail.txt"), "no newline");
    const g = spawnSync("git", ["apply", "--whitespace=nowarn", patch], {
      cwd: apply,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(s.base, "nogit"), GIT_CEILING_DIRECTORIES: s.base },
      encoding: "utf8",
    });
    expect(g.stderr).toBe("");
    expect(g.status).toBe(0);
    expect(readFileSync(join(apply, "a.txt"), "utf8")).toBe("one\r\nTWO\r\nthree\r\n");
    expect(readFileSync(join(apply, "tail.txt"), "utf8")).toBe("no newline, edited");
    expect(readFileSync(join(apply, "new.txt"), "utf8")).toBe("fresh\n");
  });

  test("log lists the checkpoints where a file changed, who changed it, and writes a patch", async () => {
    const { s, c1, c2, c3 } = await seed();
    const out = (await runCli(["checkpoint", "log", "a.txt", ...flags(s)])).output as {
      changes: { checkpointId: number; change: string; by: string }[];
    };
    expect(out.changes.map((c) => [c.checkpointId, c.change, c.by])).toEqual([
      [c1, "present", "first checkpoint"],
      [c2, "modified", "agent (write_file)"],
      [c3, "modified", "user (outside the agent)"],
    ]);
    const file = join(s.base, "log.diff");
    await runCli(["checkpoint", "log", "a.txt", "--patch", String(c3), "--out", file, ...flags(s)]);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("+user edit\n");
    expect(text).not.toContain("tail.txt");
  });
});

describe("run diff", () => {
  test("compares files, tools, cost and verifier of two runs", async () => {
    const { s } = await seed();
    const db = openLog(s.dbPath);
    try {
      startRun(db, "r3");
      createCheckpoint(db, "r3", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: s.root, stateDir: s.stateDir });
      await agentWrite(db, "r3", s.root, s.stateDir, "new.txt", "other\n");
      await agentWrite(db, "r3", s.root, s.stateDir, "z.txt", "z\n");
      appendEvent(db, "r3", "model.turn", { text: "x" }, { actor: "model", tokensIn: 10, tokensOut: 2, costUsd: 0.5 });
      createCheckpoint(db, "r3", { registry: defaultRegistry(), label: "end", projectRoot: s.root, stateDir: s.stateDir, verifier: { ok: false, kind: "test", command: "bun test" } });
    } finally {
      db.close();
    }
    const out = (await runCli(["run", "diff", "r1", "r3", ...flags(s)])).output as Record<string, any>;
    expect(out.a.tools).toEqual({ write_file: 3 });
    expect(out.b.tools).toEqual({ write_file: 2 });
    expect(out.a.verifier).toMatchObject({ ok: true });
    expect(out.b.verifier).toMatchObject({ ok: false });
    expect(out.b.costUsd).toBeCloseTo(0.5);
    expect(out.files.both).toEqual(["new.txt"]);
    expect(out.files.onlyB).toEqual(["z.txt"]);
    expect(out.files.onlyA).toContain("tail.txt");
    expect(out.endStateDiffers).toContain("z.txt");
    await expect(runCli(["run", "diff", "r1", "r2", ...flags(s)])).rejects.toThrow(/another project/);
  });
});

describe("checkpoint diff --patch edge files", () => {
  test("deleted, empty new and empty deleted files round-trip through git apply", async () => {
    const s = scratch();
    writeFileSync(join(s.root, "del.txt"), "gone\n");
    writeFileSync(join(s.root, "empty-del.txt"), "");
    writeFileSync(join(s.root, "keep.txt"), "keep\n");
    const db = openLog(s.dbPath);
    let c1: number;
    let c2: number;
    try {
      startRun(db, "r1");
      c1 = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "a", projectRoot: s.root, stateDir: s.stateDir }).checkpointId;
      rmSync(join(s.root, "del.txt"));
      rmSync(join(s.root, "empty-del.txt"));
      writeFileSync(join(s.root, "empty-new.txt"), "");
      c2 = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "b", projectRoot: s.root, stateDir: s.stateDir }).checkpointId;
    } finally {
      db.close();
    }
    const patch = join(s.base, "edge.diff");
    const out = (await runCli(["checkpoint", "diff", String(c1), String(c2), "--patch", patch, ...flags(s)])).output as { files: string[] };
    expect(out.files).toEqual(["del.txt", "empty-del.txt", "empty-new.txt"]);
    const apply = join(s.base, "apply");
    mkdirSync(apply);
    writeFileSync(join(apply, "del.txt"), "gone\n");
    writeFileSync(join(apply, "empty-del.txt"), "");
    writeFileSync(join(apply, "keep.txt"), "keep\n");
    const g = spawnSync("git", ["apply", patch], {
      cwd: apply,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(s.base, "nogit"), GIT_CEILING_DIRECTORIES: s.base },
      encoding: "utf8",
    });
    expect(g.stderr).toBe("");
    expect(g.status).toBe(0);
    expect(readdirSync(apply).sort()).toEqual(["empty-new.txt", "keep.txt"]);
    expect(readFileSync(join(apply, "empty-new.txt"), "utf8")).toBe("");
  });
});
