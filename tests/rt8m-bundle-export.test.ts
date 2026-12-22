import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { storeDbBlob } from "../src/core/db-blobs.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { encodeTranscriptItem } from "../src/core/transcript.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { buildSessionBundle } from "../src/runtime/bundle/export.ts";
import { importSessionBundle } from "../src/runtime/bundle/import.ts";
import { readZip } from "../src/runtime/bundle/zip.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const TAIL = "SYNTH9876543210abcdef";
const KEY = ["sk", "proj", TAIL].join("-");

test("bundle export scrubs ANSI-split dbblobs and non-root manifest values, keeps projectRootReal and opaqueHex, and round-trips", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt8m-bundle-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const importRoot = join(base, "imported");
  const importState = join(base, "import-state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(importRoot, { recursive: true });
  mkdirSync(importState, { recursive: true });
  writeFileSync(join(root, "a.txt"), "hello\n");

  const split = `sk-\x1b[31mproj-${TAIL}`;
  const sig = `opaque-sig-${KEY}-end`;
  const db = openLog(":memory:");
  let zip: Buffer;
  let sessionId: string;
  try {
    const sessions = new SessionStore(db);
    const rec = sessions.create({ projectRoot: root, mode: "build" });
    sessionId = rec.sessionId;
    const runId = sessions.beginTurn(rec.sessionId).runId;
    startRun(db, runId);
    createCheckpoint(db, runId, { registry: defaultRegistry(), label: "ck1", projectRoot: root, stateDir });
    // storeDbBlob refuses this value, so write it the way an older version stored it.
    const rawToolBuf = Buffer.from(JSON.stringify({ kind: "tool_result", toolCallId: "c1", ok: true, content: split }), "utf8");
    const ref = sha256Hex(rawToolBuf);
    db.query("INSERT INTO blob_store (hash, bytes) VALUES (?, ?)").run(ref, rawToolBuf);
    const aRef = storeDbBlob(
      db,
      encodeTranscriptItem({
        kind: "assistant",
        text: "ok",
        reasoning: [{ field: "thinking", text: "safe", opaque: { signature: sig } }],
        toolCalls: [],
      }),
    );
    const mRef = writeManifest(stateDir, { projectRootReal: root, note: `leak ${KEY}` });
    appendEvent(
      db,
      runId,
      "transcript.append",
      {
        items: [
          { idx: 0, role: "tool", itemKind: "tool_result", source: "tool", blobRef: ref },
          { idx: 1, role: "assistant", itemKind: "assistant", source: "model", blobRef: aRef },
        ],
      },
      { actor: "kernel" },
    );
    appendEvent(db, runId, "tool.result", { tool: "write_file", ok: true, targetManifestRef: mRef }, { actor: "tool" });
    setRunStatus(db, runId, "approved", "kernel");
    setRunStatus(db, runId, "running", "kernel");
    setRunStatus(db, runId, "succeeded", "kernel");
    zip = buildSessionBundle(db, stateDir, rec.sessionId).zip;
  } finally {
    db.close();
  }

  const zipMap = readZip(zip, 16);
  const dbblobs = JSON.parse(zipMap.get("dbblobs.json")!.toString("utf8")) as Record<string, string>;
  const decodedBlobs = Object.values(dbblobs).map((b) => Buffer.from(b, "base64").toString("utf8")).join("\n");
  expect(decodedBlobs).not.toContain(TAIL);
  expect(decodedBlobs).toContain(Buffer.from(sig, "utf8").toString("hex"));

  const manifests = JSON.parse(zipMap.get("manifests.json")!.toString("utf8")) as Record<string, string>;
  for (const [h, text] of Object.entries(manifests)) {
    expect(sha256Hex(Buffer.from(text, "utf8"))).toBe(h);
    expect(text).not.toContain(TAIL);
    const obj = JSON.parse(text) as { projectRootReal?: string; skipped?: { secret?: unknown } };
    if (obj.projectRootReal !== undefined) expect(obj.projectRootReal).toBe(root);
    if (obj.skipped !== undefined) expect(Array.isArray(obj.skipped.secret)).toBe(true);
  }

  const dst = openLog(":memory:");
  try {
    const imported = importSessionBundle(dst, importState, zip, { projectRoot: importRoot });
    expect(imported.sessionId).toBe(sessionId);
    expect(imported.projectRoot).toBe(importRoot);
  } finally {
    dst.close();
  }
});
