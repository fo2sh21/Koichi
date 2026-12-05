import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { storeDbBlob } from "../../src/core/db-blobs.ts";
import { openLog } from "../../src/core/event-log.ts";
import { sha256Hex } from "../../src/core/state-dir.ts";
import { appendTranscript } from "../../src/core/transcript.ts";
import { buildSessionBundle } from "../../src/runtime/bundle/export.ts";
import { importSessionBundle } from "../../src/runtime/bundle/import.ts";
import { readZip, writeZip } from "../../src/runtime/bundle/zip.ts";
import { cleanup, scratch, seedSession, write } from "./fixtures.ts";

afterAll(cleanup);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);

function exported(): Map<string, Buffer> {
  const s = scratch("bundle-src");
  const sess = seedSession(
    s,
    (r) => write(r, "a.txt", "target"),
    (r) => write(r, "a.txt", "changed"),
  );
  const db = openLog(s.dbPath);
  try {
    const runId = (db.query("SELECT id FROM runs ORDER BY rowid LIMIT 1").get() as { id: string }).id;
    const ref = storeDbBlob(db, PNG, { allowBinary: true });
    appendTranscript(db, runId, [{ source: "user", item: { kind: "attachment", name: "x.png", media: "image", mime: "image/png", bytes: PNG.length, blobRef: ref } }]);
    return readZip(buildSessionBundle(db, s.stateDir, sess.sessionId).zip, 16);
  } finally {
    db.close();
  }
}

function resealed(entries: Map<string, Buffer>, name: string, data: Buffer): Buffer {
  const copy = new Map(entries);
  copy.set(name, data);
  const m = JSON.parse(copy.get("bundle.json")!.toString("utf8")) as { files: Record<string, string> };
  m.files[name] = sha256Hex(data);
  copy.set("bundle.json", Buffer.from(JSON.stringify(m)));
  return writeZip([...copy].map(([n, d]) => ({ name: n, data: d })));
}

function expectRefusedUntouched(zip: Buffer, re: RegExp): void {
  const t = scratch("bundle-dst");
  mkdirSync(t.stateDir, { recursive: true });
  const db = openLog(t.dbPath);
  try {
    expect(() => importSessionBundle(db, t.stateDir, zip)).toThrow(re);
    expect(db.query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM blob_store").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
  expect(readdirSync(t.stateDir)).toEqual([]);
}

describe("torture: importing a bundle whose blob bytes were tampered with", () => {
  test("one flipped byte inside a store object is refused even with the file hash fixed up", () => {
    const entries = exported();
    const m = JSON.parse(entries.get("bundle.json")!.toString("utf8")) as { objects: [string, string, number, number][] };
    const blob = m.objects.find((o) => o[1] === "blob" && o[3] > 0)!;
    const bin = Buffer.from(entries.get("objects.bin")!);
    bin[blob[2]] = bin[blob[2]]! ^ 0x20;
    expectRefusedUntouched(resealed(entries, "objects.bin", bin), new RegExp(`hash mismatch for object ${blob[0]}`));
  });

  test("one flipped byte inside an attachment blob is refused even with the file hash fixed up", () => {
    const entries = exported();
    const blobs = JSON.parse(entries.get("dbblobs.json")!.toString("utf8")) as Record<string, string>;
    const [hash, b64] = Object.entries(blobs)[0]!;
    const data = Buffer.from(b64, "base64");
    data[data.length - 1] = data[data.length - 1]! ^ 1;
    blobs[hash] = data.toString("base64");
    expectRefusedUntouched(resealed(entries, "dbblobs.json", Buffer.from(JSON.stringify(blobs))), new RegExp(`hash mismatch for blob ${hash}`));
  });
});
