import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDbBlob, storeDbBlob } from "../src/core/db-blobs.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript, loadTranscriptItem } from "../src/core/transcript.ts";

const count = (db: ReturnType<typeof openLog>) => (db.query("SELECT COUNT(*) AS n FROM blob_store").get() as { n: number }).n;

describe("blobs in the event database", () => {
  test("content-addressed: same bytes, same ref, one row", () => {
    const db = openLog(":memory:");
    const a = storeDbBlob(db, "hello");
    expect(storeDbBlob(db, Buffer.from("hello"))).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(count(db)).toBe(1);
    expect(readDbBlob(db, a).toString("utf8")).toBe("hello");
    db.close();
  });

  test("same refusals as the file store: binary, secret-shaped, oversize; bad and unknown refs", () => {
    const db = openLog(":memory:");
    expect(() => storeDbBlob(db, Buffer.from([104, 0, 105]))).toThrow(/NUL/);
    expect(() => storeDbBlob(db, ["ghp_", "B".repeat(24)].join(""))).toThrow(/secret/);
    expect(() => storeDbBlob(db, "x".repeat(1_048_577))).toThrow(/exceeds cap/);
    expect(() => readDbBlob(db, "../etc")).toThrow(/invalid blobRef/);
    expect(() => readDbBlob(db, "a".repeat(64))).toThrow(/not found/);
    db.close();
  });

  test("a stored blob can't be updated, and a tampered row is caught on read", () => {
    const db = openLog(":memory:");
    const ref = storeDbBlob(db, "original");
    expect(() => db.exec(`UPDATE blob_store SET bytes = X'00' WHERE hash = '${ref}'`)).toThrow(/never updated/);
    db.exec("DROP TRIGGER trg_blob_store_no_update");
    db.exec(`UPDATE blob_store SET bytes = CAST('forged' AS BLOB) WHERE hash = '${ref}'`);
    expect(() => readDbBlob(db, ref)).toThrow(/does not match/);
    db.close();
  });

  test("blobs and their transcript.append commit together on a file database, and survive reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-dbblob-"));
    const path = join(dir, "log.db");
    let db = openLog(path);
    startRun(db, "r");
    const item = { kind: "user_text" as const, text: "keep me" };
    const { stored } = appendTranscript(db, "r", [{ source: "user", item }]);
    // The blob is inserted before the event; the event fails (no such run), so the blob must roll back too.
    expect(() => appendTranscript(db, "no-such-run", [{ source: "user", item: { kind: "user_text", text: "lost" } }])).toThrow();
    expect(count(db)).toBe(1);
    db.close();
    db = openLog(path);
    expect(loadTranscriptItem(db, stored.meta[0].blobRef)).toEqual(item);
    db.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
});
