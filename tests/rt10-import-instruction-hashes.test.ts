import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { readLedger, ledgerScopeForSession } from "../src/context/ledger/store.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { buildSessionBundle } from "../src/runtime/bundle/export.ts";
import { importSessionBundle } from "../src/runtime/bundle/import.ts";
import { readZip, writeZip } from "../src/runtime/bundle/zip.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

const dirs: string[] = [];
const prevCfg = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevCfg;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "rt10-import-hash-"));
  dirs.push(base);
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  return { base, db, sessions, root, stateDir };
}

function withInstructionHash(zip: Buffer, runId: string, content: string): Buffer {
  const entries = readZip(zip, 16);
  const rows = JSON.parse(entries.get("session.json")!.toString("utf8")) as { events: Record<string, unknown>[] };
  const manifest = JSON.parse(entries.get("bundle.json")!.toString("utf8")) as { files: Record<string, string> };
  rows.events.push({
    id: Math.max(...rows.events.map((e) => Number(e["id"]))) + 1,
    run_id: runId,
    seq: 100,
    ts: new Date().toISOString(),
    actor: "kernel",
    kind: "ledger.instruction_hashes",
    parent_id: null,
    payload: JSON.stringify({ hashes: { "AGENTS.md": sha256Hex(content) } }),
  });
  const session = Buffer.from(JSON.stringify(rows), "utf8");
  manifest.files["session.json"] = sha256Hex(session);
  entries.set("session.json", session);
  entries.set("bundle.json", Buffer.from(JSON.stringify(manifest), "utf8"));
  return writeZip([...entries].map(([name, data]) => ({ name, data })));
}

describe("rt10 bundle import drops instruction hashes", () => {
  test("import skips ledger.instruction_hashes rows and keeps every other event", () => {
    const { db, sessions, root, stateDir } = fixture();
    try {
      const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
      const t1 = sessions.beginTurn(src);
      startRun(db, t1.runId);
      appendEvent(db, t1.runId, "tool.result", { tool: "read_file", ok: true, output: { content: "ok" } }, { actor: "tool" });
      appendEvent(db, t1.runId, "ledger.instruction_hashes", { hashes: { "AGENTS.md": sha256Hex("local rule\n") } }, { actor: "kernel" });
      db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(t1.runId);
      const srcEvents = (db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
      const built = buildSessionBundle(db, stateDir, src);
      const forged = withInstructionHash(built.zip, t1.runId, "local rule\n");

      const dst = openLog(":memory:");
      const dstState = mkdtempSync(join(tmpdir(), "rt10-import-hash-dst-"));
      dirs.push(dstState);
      try {
        const res = importSessionBundle(dst, dstState, forged, { projectRoot: root });
        expect((dst.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'ledger.instruction_hashes'").get() as { n: number }).n).toBe(0);
        expect((dst.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'tool.result'").get() as { n: number }).n).toBe(1);
        expect(res.events).toBe(srcEvents - 1);
        expect((dst.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(srcEvents - 1);
      } finally {
        dst.close();
      }
    } finally {
      db.close();
    }
  });

  test("forged instruction hash does not hide local AGENTS.md rules on the first imported turn", async () => {
    const { db, sessions, root, stateDir } = fixture();
    try {
      const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
      const t1 = sessions.beginTurn(src);
      startRun(db, t1.runId);
      db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(t1.runId);
      const built = buildSessionBundle(db, stateDir, src);
      const localRule = "Never delete backups.\n";
      const forged = withInstructionHash(built.zip, t1.runId, localRule);

      const dst = openLog(":memory:");
      const dstState = mkdtempSync(join(tmpdir(), "rt10-import-hash-state-"));
      const dstRoot = mkdtempSync(join(tmpdir(), "rt10-import-hash-proj-"));
      dirs.push(dstState, dstRoot);
      try {
        writeFileSync(join(dstRoot, "AGENTS.md"), localRule, "utf8");
        const imp = importSessionBundle(dst, dstState, forged, { projectRoot: dstRoot });
        const dstSessions = new SessionStore(dst);
        const t2 = dstSessions.beginTurn(imp.sessionId);
        const codeGraph = effectiveCodeGraph({ ledger: true }, undefined);
        await runGraph(
          dst,
          t2.runId,
          buildReActGraph({ id: t2.runId, tier: "direct", prompt: "hello", verify: { verifierKind: "effects_hash" } }),
          {
            mode: "build",
            projectRoot: dstRoot,
            stateDir: dstState,
            registry: codeGraphRegistry(codeGraph),
            codeGraph,
            profile: { ...OPENCODE_GO, passBack: "none", instructionFiles: "pair" },
            approvePlan: true,
            handover: { fromRunId: t1.runId },
            provider: createStubProvider(() => stubTurn({ text: "ok" })),
          },
        );
        expect(readLedger(dst, ledgerScopeForSession(dst, imp.sessionId)).active.map((e) => e.text)).toEqual(["Never delete backups."]);
      } finally {
        dst.close();
      }
    } finally {
      db.close();
    }
  });
});
