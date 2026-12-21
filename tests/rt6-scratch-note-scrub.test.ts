import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
const dbs: ReturnType<typeof openLog>[] = [];
afterAll(() => {
  for (const db of dbs) {
    try { db.close(); } catch {}
  }
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

test("turn 1 sends the scrubbed scratch folder note matching what is stored", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt6-df1-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const fakeScratch = join(homedir(), "koichi-nonexistent-scratch-probe");
  const db = openLog(":memory:");
  dbs.push(db);
  const p = createStubProvider(() => stubTurn({ text: "done" }));
  await runGraph(db, "df1-run", buildReActGraph({ id: "df1-run", prompt: "hi" }), {
    mode: "build",
    projectRoot: root,
    stateDir,
    provider: p,
    scratchDir: fakeScratch,
  });
  const sentScratch = (p.requests[0]!.body as { messages: { content: string }[] }).messages.find((m) =>
    m.content.includes("Scratch folder:"),
  )!.content;
  const storedScratch = projectedTranscript(db, "df1-run")
    .filter((r) => r.superseded_by === null)
    .map((r) => loadTranscriptItem(db, r.blob_ref))
    .find((i) => i.kind === "note" && i.text.startsWith("Scratch folder:"));
  expect(storedScratch?.kind).toBe("note");
  expect(sentScratch).toContain(storedScratch?.kind === "note" ? storedScratch.text : "");
  expect(sentScratch).not.toContain(homedir());
});
