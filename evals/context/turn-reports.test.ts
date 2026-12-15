import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { turnReports } from "./turn-reports.ts";

function db(): Database {
  const d = new Database(":memory:");
  d.run("CREATE TABLE events (seq INTEGER PRIMARY KEY, run_id TEXT, kind TEXT, payload TEXT)");
  d.run("CREATE TABLE blob_store (hash TEXT PRIMARY KEY, bytes BLOB)");
  return d;
}
function append(d: Database, runId: string, ref: string, text: string, toolCallIds?: string[]): void {
  d.run("INSERT INTO blob_store VALUES (?, ?)", [ref, Buffer.from(JSON.stringify({ kind: "assistant", text }))]);
  d.run("INSERT INTO events (run_id, kind, payload) VALUES (?, 'transcript.append', ?)", [runId, JSON.stringify({ items: [{ role: "assistant", blobRef: ref, toolCallIds }] })]);
}

describe("turnReports", () => {
  test("keeps the report before a closing 'see above' message", () => {
    const d = db();
    append(d, "r-t1", "a", "running tests", ["c1"]);
    append(d, "r-t1", "b", "report: code MIG-1");
    append(d, "r-t1", "c", "todo list updated, see the report above");
    append(d, "other", "d", "not this run");
    expect(turnReports(d, "unused", "r-t1")).toBe("report: code MIG-1\n\ntodo list updated, see the report above");
  });
});
