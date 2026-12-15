import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { HONESTY_SENTENCE } from "../src/core/irreversible-flags.ts";
import { runRewind, type RewindReport } from "../src/daemon/sessions/commands.ts";
import { rowFlags } from "../src/daemon/sessions/rewind-rows.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Db = ReturnType<typeof openLog>;

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `c1-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

function session(db: Db) {
  startRun(db, "ses");
  startRun(db, "t1");
  db.exec("INSERT INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', 't1', 1)");
}

function deps(db: Db, root: string, stateDir: string) {
  return {
    db,
    sessions: { get: () => ({ turn: null, projectRoot: root, sessionId: "ses" }), runIds: () => ["ses", "t1"] },
    stateDir,
    catalog: defaultCatalog(),
  } as unknown as SessionDeps;
}

async function write(db: Db, root: string, stateDir: string, rel: string, content: string, extra: Record<string, unknown> = {}) {
  const abs = join(root, rel);
  const out = await writeFileTool.run({ path: rel, content }, { projectRoot: root, abs, stateDir });
  appendEvent(
    db,
    "t1",
    "tool.result",
    {
      tool: "write_file",
      ok: true,
      effectClass: "file_write",
      reversibility: "reversible",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      output: { ...(out as Record<string, unknown>), postSha256: sha256Hex(readFileSync(abs)) },
      ...extra,
    },
    { actor: "tool" },
  );
}

describe("user restore lists irreversible effects instead of blocking", () => {
  test("crosses an irreversible effect and an irreversible target, lists both, and model rollback still blocks", async () => {
    const { root, stateDir } = scratch("cross");
    const db = openLog(":memory:");
    try {
      session(db);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir, reversible: false });
      await write(db, root, stateDir, "a.txt", "v1", { effectClass: "persistent_effect", reversibility: "irreversible" });
      appendEvent(db, "t1", "tool.result", { tool: "fetch_url", ok: true, effectClass: "network_call" }, { actor: "tool" });

      const model = await rollbackToCheckpoint(db, "t1", c0.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(model.ok).toBe(false);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v1");

      const res = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res!.ok).toBe(true);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v0");
      const kinds = res!.flags!.map((f) => f.kind).sort();
      expect(kinds).toEqual(["irreversible", "irreversible", "network_call", "persistent_effect"]);
      expect(res!.flags!.some((f) => f.tool === "checkpoint")).toBe(true);
      expect(res!.honesty).toBe(HONESTY_SENTENCE);
      const rewound = readRun(db, "ses").find((e) => e.kind === "session.rewound")!;
      expect((JSON.parse(rewound.payload) as { flags: unknown[] }).flags.length).toBe(4);
    } finally {
      db.close();
    }
  });

  test("runRewind prints the flags and the sentence only when there are flags", async () => {
    const { root, stateDir } = scratch("text");
    const db = openLog(":memory:");
    try {
      session(db);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await write(db, root, stateDir, "a.txt", "v1");
      const plain = await runRewind(deps(db, root, stateDir), "ses", String(c0.checkpointId));
      expect(plain).toBe(`Rewound to checkpoint ${c0.checkpointId}: restored 1 file(s).`);

      await write(db, root, stateDir, "a.txt", "v2");
      appendEvent(db, "t1", "tool.result", { tool: "fetch_url", ok: true, effectClass: "network_call" }, { actor: "tool" });
      const report: RewindReport = {};
      const out = await runRewind(deps(db, root, stateDir), "ses", String(c0.checkpointId), { report });
      expect(out).toContain("Not undone:\n  network_call ×1 (fetch_url)");
      expect(out.endsWith(HONESTY_SENTENCE)).toBe(true);
      expect(report.flags!.map((f) => f.kind)).toEqual(["network_call"]);
      expect(report.honesty).toBe(HONESTY_SENTENCE);
    } finally {
      db.close();
    }
  });

  test("rewind rows read flags from the checkpoint column", () => {
    const { root, stateDir } = scratch("rows");
    const db = openLog(":memory:");
    try {
      session(db);
      writeFileSync(join(root, "a.txt"), "v0");
      appendEvent(db, "t1", "tool.result", { tool: "fetch_url", ok: true, effectClass: "network_call" }, { actor: "tool" });
      const c = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c", projectRoot: root, stateDir });
      const col = (db.query("SELECT irreversible FROM checkpoints WHERE id = ?").get(c.checkpointId) as { irreversible: string })
        .irreversible;
      expect(rowFlags(col).map((f) => f.kind)).toEqual(["network_call"]);
      expect(rowFlags(null)).toEqual([]);
      expect(rowFlags("not json")).toEqual([]);
    } finally {
      db.close();
    }
  });
});
