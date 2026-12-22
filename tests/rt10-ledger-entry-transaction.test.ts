import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { addLedgerEntry, proposeLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { openLog, startRun, withEventTransaction } from "../src/core/event-log.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";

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

describe("rt10 ledger entry writes are transactional", () => {
  test("nested ledger writes share the open transaction and roll back with it", () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-ledger-tx-"));
    dirs.push(base);
    process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const out = withEventTransaction(db, () => {
        const first = addLedgerEntry(db, "r1", { runId: "r1" }, { kind: "rule", text: "Prefer bun.", source: "slash", seq: 1 });
        const duplicate = addLedgerEntry(db, "r1", { runId: "r1" }, { kind: "rule", text: "Prefer bun.", source: "slash", seq: 1 });
        const proposal = proposeLedgerEntry(db, "r1", { runId: "r1" }, { kind: "rule", text: "Prefer tabs.", seq: 2 });
        return { first, duplicate, proposal };
      });
      expect(out.first.added).toBe(true);
      expect(out.duplicate).toEqual({ entry: out.first.entry, added: false });
      expect(out.proposal?.id).not.toBe(out.first.entry.id);
      const state = readLedger(db, { runId: "r1" });
      expect(state.active.map((e) => e.text)).toEqual(["Prefer bun."]);
      expect(state.proposed.map((e) => e.text)).toEqual(["Prefer tabs."]);

      expect(() =>
        withEventTransaction(db, () => {
          addLedgerEntry(db, "r1", { runId: "r1" }, { kind: "rule", text: "Rolled back rule.", source: "slash", seq: 3 });
          throw new Error("abort outer transaction");
        }),
      ).toThrow("abort outer transaction");
      expect(readLedger(db, { runId: "r1" }).active.map((e) => e.text)).toEqual(["Prefer bun."]);
    } finally {
      db.close();
    }
  });

  test("concurrent processes allocate distinct ledger ids without dropping entries", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-ledger-mp-"));
    dirs.push(base);
    process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
    const dbPath = join(base, "shared.db");
    const db = openLog(dbPath);
    const sessions = new SessionStore(db);
    const sid = sessions.create({ projectRoot: base, mode: "build" }).sessionId;
    db.close();

    const workerPath = join(base, "worker.ts");
    const logUrl = pathToFileURL(resolve(import.meta.dir, "../src/core/event-log.ts")).href;
    const storeUrl = pathToFileURL(resolve(import.meta.dir, "../src/context/ledger/store.ts")).href;
    writeFileSync(
      workerPath,
      `import { openLog } from ${JSON.stringify(logUrl)};
import { addLedgerEntry, proposeLedgerEntry } from ${JSON.stringify(storeUrl)};
const [dbFile, sessionId, tag] = process.argv.slice(2);
let db;
for (let attempt = 0; ; attempt++) {
  try {
    db = openLog(dbFile!);
    break;
  } catch (e) {
    if (attempt >= 100 || !/SQLITE_BUSY|database is locked/.test(String(e))) throw e;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}
try {
  for (let i = 0; i < 10; i++) {
    addLedgerEntry(db, sessionId!, { sessionId: sessionId! }, { kind: "rule", text: \`Added \${tag}-\${i}.\`, source: "slash", seq: 0 });
  }
  for (let i = 0; i < 5; i++) {
    proposeLedgerEntry(db, sessionId!, { sessionId: sessionId! }, { kind: "rule", text: \`Proposed \${tag}-\${i}.\`, seq: 0 });
  }
} finally {
  db.close();
}
`,
      "utf8",
    );
    const tags = ["A", "B", "C", "D"];
    const procs = tags.map((tag) => Bun.spawn([process.execPath, workerPath, dbPath, sid, tag], { stdout: "pipe", stderr: "pipe" }));
    const codes = await Promise.all(procs.map((p) => p.exited));
    const errs = await Promise.all(procs.map((p) => new Response(p.stderr).text()));
    expect({ codes, errs }).toEqual({ codes: [0, 0, 0, 0], errs: ["", "", "", ""] });

    const check = openLog(dbPath);
    try {
      const state = readLedger(check, { sessionId: sid });
      expect(state.active).toHaveLength(40);
      expect(state.proposed).toHaveLength(20);
      const ids = [...state.active, ...state.proposed].map((e) => e.id);
      expect(new Set(ids).size).toBe(60);
    } finally {
      check.close();
    }
  }, 60000);
});
