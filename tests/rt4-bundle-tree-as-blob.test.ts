import { expect, test } from "bun:test";
import { openLog } from "../src/core/event-log.ts";
import { verifyStore } from "../src/core/store/verify.ts";
import { buildSessionBundle } from "../src/runtime/bundle/export.ts";
import { importSessionBundle } from "../src/runtime/bundle/import.ts";
import { readZip, writeZip } from "../src/runtime/bundle/zip.ts";
import { cleanup, scratch, seedSession, write } from "./torture/fixtures.ts";

function buildTampered(tamper: (bundle: { files: Record<string, string>; objects: [string, string, number, number][] }) => void): {
  bad: Buffer;
  dst: ReturnType<typeof scratch>;
} {
  const s = scratch("rt4-tree-as-blob");
  const { sessionId } = seedSession(
    s,
    (r) => write(r, "a.txt", "v0"),
    (r) => write(r, "a.txt", "v1"),
  );
  const src = openLog(s.dbPath);
  const { zip } = buildSessionBundle(src, s.stateDir, sessionId);
  src.close();
  const entries = readZip(zip, 16);
  const bundle = JSON.parse(entries.get("bundle.json")!.toString("utf8")) as {
    files: Record<string, string>;
    objects: [string, string, number, number][];
  };
  tamper(bundle);
  entries.set("bundle.json", Buffer.from(JSON.stringify(bundle)));
  const bad = writeZip([...entries].map(([name, data]) => ({ name, data })));
  return { bad, dst: scratch("rt4-tree-as-blob-dst") };
}

test("an untampered bundle imports and verifies clean", () => {
  const { bad, dst } = buildTampered(() => {});
  const db = openLog(dst.dbPath);
  try {
    importSessionBundle(db, dst.stateDir, bad);
    expect(verifyStore(db, dst.stateDir).missing).toEqual([]);
  } finally {
    db.close();
    cleanup();
  }
});

test("import refuses a checkpoint tree smuggled as a blob", () => {
  const s = scratch("rt4-tree-as-blob-src");
  const { sessionId } = seedSession(
    s,
    (r) => write(r, "a.txt", "v0"),
    (r) => write(r, "a.txt", "v1"),
  );
  const src = openLog(s.dbPath);
  const created = (src.query("SELECT payload FROM events WHERE kind = 'checkpoint.created' ORDER BY id LIMIT 1").get() as { payload: string });
  const treeRef = (JSON.parse(created.payload) as { treeRef: string }).treeRef;
  const { zip } = buildSessionBundle(src, s.stateDir, sessionId);
  src.close();
  const entries = readZip(zip, 16);
  const bundle = JSON.parse(entries.get("bundle.json")!.toString("utf8")) as {
    files: Record<string, string>;
    objects: [string, string, number, number][];
  };
  const tuple = bundle.objects.find(([h]) => h === treeRef);
  expect(tuple).toBeDefined();
  expect(tuple![1]).toBe("tree");
  tuple![1] = "blob";
  entries.set("bundle.json", Buffer.from(JSON.stringify(bundle)));
  const bad = writeZip([...entries].map(([name, data]) => ({ name, data })));

  const t = scratch("rt4-tree-as-blob-dst");
  const db = openLog(t.dbPath);
  try {
    expect(() => importSessionBundle(db, t.stateDir, bad)).toThrow(/not a tree/);
    expect(db.query("SELECT COUNT(*) AS n FROM checkpoints").get()).toEqual({ n: 0 });
  } finally {
    db.close();
    cleanup();
  }
});
