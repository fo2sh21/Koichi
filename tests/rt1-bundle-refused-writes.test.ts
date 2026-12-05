import { afterAll, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { buildSessionBundle } from "../src/runtime/bundle/export.ts";
import { importSessionBundle } from "../src/runtime/bundle/import.ts";
import { readZip, writeZip } from "../src/runtime/bundle/zip.ts";
import { cleanup, scratch, seedSession, write } from "./torture/fixtures.ts";

afterAll(cleanup);

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (p: string): void => {
    for (const n of readdirSync(p, { withFileTypes: true })) (n.isDirectory() ? walk : (f: string) => out.push(f))(join(p, n.name));
  };
  try {
    walk(dir);
  } catch {}
  return out;
}

test("#171: an import refused after its objects are staged leaves no packs or manifests behind", () => {
  const s = scratch("rt1-171");
  const { sessionId } = seedSession(
    s,
    (r) => write(r, "a.txt", "v0"),
    (r) => write(r, "a.txt", "v1"),
  );
  const src = openLog(s.dbPath);
  const entries = readZip(buildSessionBundle(src, s.stateDir, sessionId).zip, 16);
  src.close();
  const session = JSON.parse(entries.get("session.json")!.toString("utf8")) as { runs: Record<string, unknown>[] };
  const ids = session.runs.map((r) => String(r["id"]));
  session.runs[0]!["parent_run_id"] = ids[1];
  session.runs[1]!["parent_run_id"] = ids[0];
  const sessionBuf = Buffer.from(JSON.stringify(session));
  const m = JSON.parse(entries.get("bundle.json")!.toString("utf8")) as { files: Record<string, string> };
  m.files["session.json"] = sha256Hex(sessionBuf);
  entries.set("session.json", sessionBuf);
  entries.set("bundle.json", Buffer.from(JSON.stringify(m)));
  const bad = writeZip([...entries].map(([name, data]) => ({ name, data })));

  const t = scratch("rt1-171-dst");
  const db = openLog(t.dbPath);
  try {
    expect(() => importSessionBundle(db, t.stateDir, bad)).toThrow(/parent cycle/);
    expect(db.query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
  expect(files(t.stateDir)).toEqual([]);
});
