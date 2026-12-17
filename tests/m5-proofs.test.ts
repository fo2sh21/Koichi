import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import { SNAPSHOT_MAX_BYTES } from "../src/core/store/packs.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { encodeTree, parseTree } from "../src/core/store/tree.ts";
import { runCli } from "../src/runtime/cli.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function base(name: string): string {
  const b = mkdtempSync(join(tmpdir(), `lma-m5proof-${name}-`));
  dirs.push(b);
  return b;
}

function listing(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(abs, r);
      else out[r] = `${statSync(abs).mtimeMs}:${readFileSync(abs).toString("base64")}`;
    }
  };
  walk(root, "");
  return out;
}

const H = "a".repeat(64);

describe("doc 37 §28.16 proofs", () => {
  test("tree names with .., separators, NUL or newlines are rejected on encode and parse", () => {
    for (const name of ["..", ".", "a/b", "a\\b", "a\u0000b", "a\nb", "a\rb"]) {
      expect(() => encodeTree([{ kind: "f", name, hash: H, size: 1 }])).toThrow();
      expect(() => parseTree(Buffer.from(`f ${H} 1 ${name}`, "utf8"))).toThrow();
    }
  });

  test("a path that turned large between checkpoints is untouched and listed as not restored", () => {
    const b = base("large");
    const rootA = join(b, "a");
    const rootB = join(b, "b");
    const state = join(b, "state");
    for (const d of [rootA, rootB, state]) mkdirSync(d);
    writeFileSync(join(rootA, "big.bin"), "small");
    writeFileSync(join(rootB, "big.bin"), Buffer.alloc(SNAPSHOT_MAX_BYTES + 1, 1));
    const a = snapshotWorkspace({ rootReal: rootA, stateDir: state }).treeRef;
    const bt = snapshotWorkspace({ rootReal: rootB, stateDir: state }).treeRef;
    const toA = planRestore(state, bt, a, { caseInsensitive: false });
    expect(toA.ops).toEqual([]);
    expect(toA.notRestored).toEqual(["big.bin"]);
    const toB = planRestore(state, a, bt, { caseInsensitive: false });
    expect(toB.ops).toEqual([]);
    expect(toB.notRestored).toEqual(["big.bin"]);
  });

  test("bisect never writes inside the project root, even when the command writes to its cwd", async () => {
    const b = base("bisect");
    const root = join(b, "proj");
    const stateDir = join(b, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    writeFileSync(join(root, "check.js"), `require("fs").writeFileSync("out.txt", "x"); process.exit(require("fs").readFileSync("s.txt", "utf8").includes("bad") ? 1 : 0);\n`);
    const dbPath = join(b, "harness.db");
    const db = openLog(dbPath);
    const ids: number[] = [];
    try {
      startRun(db, "r1");
      for (const st of ["ok1", "ok2", "bad3", "bad4"]) {
        writeFileSync(join(root, "s.txt"), st);
        ids.push(createCheckpoint(db, "r1", { registry: defaultRegistry(), label: st, projectRoot: root, stateDir }).checkpointId);
      }
    } finally {
      db.close();
    }
    const before = listing(root);
    const res = (await runCli(["checkpoint", "bisect", String(ids[0]), String(ids[3]), "--yes", "--db", dbPath, "--state-dir", stateDir, "--project-root", root, "--", "bun", "check.js"])).output as { firstBad: { checkpointId: number } };
    expect(res.firstBad.checkpointId).toBe(ids[2]);
    expect(listing(root)).toEqual(before);
  }, 60_000);
});

describe("doc 37 §28.18 C5 proof", () => {
  test("session B's write is never silently reverted by session A's rollback", async () => {
    const b = base("twosess");
    const root = join(b, "proj");
    const stateDir = join(b, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    writeFileSync(join(root, "a.txt"), "A0");
    writeFileSync(join(root, "shared.txt"), "S0");
    const db = openLog(join(b, "harness.db"));
    const write = async (runId: string, rel: string, content: string) => {
      const abs = join(root, rel);
      const output = await writeFileTool.run({ path: rel, content }, { projectRoot: root, abs, stateDir });
      appendEvent(db, runId, "tool.result", { tool: "write_file", ok: true, effectClass: "file_write", reversibility: "reversible", targetHash: hashCanonicalPath(abs), targetManifestRef: writeManifest(stateDir, { abs }), output }, { actor: "tool" });
    };
    try {
      startRun(db, "runA");
      startRun(db, "runB");
      const ckpt = createCheckpoint(db, "runA", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "a0" });
      await write("runA", "a.txt", "A1");
      await write("runB", "shared.txt", "B-WROTE");
      const res = await rollbackToCheckpoint(db, "runA", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(readFileSync(join(root, "shared.txt"), "utf8")).toBe("B-WROTE");
      if (res.ok) expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("A0");
    } finally {
      db.close();
    }
  });
});
