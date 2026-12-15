import { defaultRegistry } from "../../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAttachment } from "../../src/context/attachments.ts";
import { harnessNote } from "../../src/context/markers.ts";
import { readDbBlob } from "../../src/core/db-blobs.ts";
import { openLog, readRun } from "../../src/core/event-log.ts";
import { projectedTranscript } from "../../src/core/projections.ts";
import { loadTranscriptItem } from "../../src/core/transcript.ts";
import { resumeGraph, runGraph, type RunAttachment } from "../../src/graph/executor.ts";
import type { GraphManifestSpec } from "../../src/graph/nodes.ts";
import { localProfile } from "../../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../../src/providers/stub.ts";
import { auditRun, replayRun } from "../../src/runtime/cli.ts";
import { askUserTool } from "../../src/tools/ask_user.ts";
import { currentTimeTool } from "../../src/tools/current_time.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { createRegistry } from "../../src/tools/registry.ts";
import { writeFileTool } from "../../src/tools/write_file.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
const SUMMARY_TEXT = [
  "## Goal",
  "Summarize task",
  "## Done",
  "Read files",
  "## Decisions",
  "Keep going",
  "## Files touched",
  "big.txt",
  "## Failed attempts",
  "None",
  "## Open problems",
  "None",
  "## Next",
  "Finish",
].join("\n");

function makeEnv(name: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `lma-run-attach-${name}-`)));
  tempDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

function loadOrThrow(path: string, root: string, stateDir: string): RunAttachment {
  const res = loadAttachment(path, { projectRoot: root, stateDir });
  if (!res.ok) throw new Error(`unexpected refusal for ${path}: ${res.reason}`);
  return { part: res.part, content: res.content };
}

function loopManifest(prompt = "inspect the attachments"): GraphManifestSpec {
  return {
    id: "attach-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      {
        id: "loop-1",
        kind: "loop",
        declaredEffectClass: "read",
        maxIterations: 8,
        terminationCondition: { op: "eq", path: "done", value: true },
        prompt,
      },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function isSummaryRequest(req: { body: Record<string, unknown> }): boolean {
  const msgs = req.body.messages as { content?: unknown }[];
  const last = msgs[msgs.length - 1]?.content;
  return typeof last === "string" && last.includes("Write a summary of the conversation");
}

describe("run attachments", () => {
  test("image and text reach first request in order for imageInput on and off", async () => {
    const { root, stateDir } = makeEnv("order");
    writeFileSync(join(root, "pic.png"), PNG_BYTES);
    writeFileSync(join(root, "notes.md"), "# Heading\nhello\n", "utf8");
    const attachments = [loadOrThrow("pic.png", root, stateDir), loadOrThrow("notes.md", root, stateDir)];

    const dbOn = openLog(":memory:");
    const pOn = createStubProvider([stubTurn({ text: "seen image" })]);
    const outOn = await runGraph(dbOn, "att-on", loopManifest(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attachments,
      provider: pOn,
      profile: localProfile("http://127.0.0.1:9/v1", { imageInput: true, instructionFiles: "off" }),
    });
    expect(outOn.status).toBe("succeeded");
    const msgsOn = pOn.requests[0]!.body.messages as Record<string, unknown>[];
    expect(msgsOn.slice(1)).toEqual([
      { role: "user", content: "inspect the attachments" },
      {
        role: "user",
        content: [
          { type: "text", text: "Attached image: pic.png" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BYTES.toString("base64")}` } },
        ],
      },
      { role: "user", content: "Attached file notes.md (text/markdown):\n# Heading\nhello\n" },
    ]);

    const txRows = projectedTranscript(dbOn, "att-on");
    expect(txRows.map((r) => [r.source, r.item_kind])).toEqual([
      ["user", "user_text"],
      ["user", "attachment"],
      ["user", "attachment"],
      ["model", "assistant"],
    ]);
    const txItems = txRows.map((r) => loadTranscriptItem(dbOn, r.blob_ref));
    expect(txItems[1]!.kind === "attachment" && readDbBlob(dbOn, txItems[1]!.blobRef).equals(PNG_BYTES)).toBe(true);
    expect(txItems[2]!.kind === "attachment" && readDbBlob(dbOn, txItems[2]!.blobRef).toString("utf8") === "# Heading\nhello\n").toBe(true);
    dbOn.close();

    const dbOff = openLog(":memory:");
    const pOff = createStubProvider([stubTurn({ text: "no vision" })]);
    const outOff = await runGraph(dbOff, "att-off", loopManifest(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attachments,
      provider: pOff,
      profile: localProfile("http://127.0.0.1:9/v1", { imageInput: false, instructionFiles: "off" }),
    });
    expect(outOff.status).toBe("succeeded");
    const msgsOff = pOff.requests[0]!.body.messages as Record<string, unknown>[];
    expect(msgsOff.slice(1)).toEqual([
      { role: "user", content: "inspect the attachments" },
      {
        role: "user",
        content: harnessNote('The image "pic.png" was attached, but this model can\'t read images. Ask the user if it matters.'),
      },
      { role: "user", content: "Attached file notes.md (text/markdown):\n# Heading\nhello\n" },
    ]);
    dbOff.close();
  });

  test("second turn and transient retry resend same bytes without duplicating attachment entries", async () => {
    const { root, stateDir } = makeEnv("append");
    writeFileSync(join(root, "pic.png"), PNG_BYTES);
    writeFileSync(join(root, "notes.md"), "check me", "utf8");
    writeFileSync(join(root, "extra.txt"), "file body", "utf8");
    const attachments = [loadOrThrow("pic.png", root, stateDir), loadOrThrow("notes.md", root, stateDir)];

    let call = 0;
    const provider = createStubProvider(() => {
      call++;
      if (call === 1) throw new Error("transient glitch");
      if (call === 2) return stubTurn({ calls: [{ name: "read_file", args: { path: "extra.txt" } }] });
      return stubTurn({ text: "all done" });
    });

    const db = openLog(":memory:");
    const out = await runGraph(db, "att-loop", loopManifest(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attachments,
      provider,
      profile: localProfile("http://127.0.0.1:9/v1", { imageInput: true, instructionFiles: "off" }),
    });
    expect(out.status).toBe("succeeded");
    expect(provider.requests).toHaveLength(3);

    const req1Msgs = JSON.stringify(provider.requests[1]!.body.messages).slice(0, -1);
    const req2Msgs = JSON.stringify(provider.requests[2]!.body.messages);
    expect(req2Msgs.startsWith(req1Msgs)).toBe(true);

    const attItems = projectedTranscript(db, "att-loop").filter((r) => r.item_kind === "attachment");
    expect(attItems).toHaveLength(2);
    expect(auditRun(db, "att-loop", stateDir, defaultRegistry()).ok).toBe(true);
    expect(replayRun(db, "att-loop").status).toBe("succeeded");
    db.close();
  });

  test("paused run that resumes does not duplicate attachments", async () => {
    const { root, stateDir } = makeEnv("resume");
    writeFileSync(join(root, "pic.png"), PNG_BYTES);
    writeFileSync(join(root, "notes.md"), "context", "utf8");
    const attachments = [loadOrThrow("pic.png", root, stateDir), loadOrThrow("notes.md", root, stateDir)];
    const profile = localProfile("http://127.0.0.1:9/v1", { imageInput: true, instructionFiles: "off" });

    const db = openLog(":memory:");
    const p1 = createStubProvider([stubTurn({ calls: [{ name: "ask_user", args: { question: "proceed?" } }] })]);
    const paused = await runGraph(db, "att-pause", loopManifest(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attachments,
      provider: p1,
      profile,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-ask");

    const p2 = createStubProvider([stubTurn({ text: "resumed ok" })]);
    const resumed = await resumeGraph(db, "att-pause", {
      mode: "build",
      projectRoot: root,
      stateDir,
      answer: "yes",
      attachments,
      provider: p2,
      profile,
    });
    expect(resumed.status).toBe("succeeded");
    expect(projectedTranscript(db, "att-pause").filter((r) => r.item_kind === "attachment")).toHaveLength(2);
    const msgs = p2.requests[0]!.body.messages as { role: string }[];
    expect(msgs.filter((m) => m.role === "user")).toHaveLength(4);
    expect(auditRun(db, "att-pause", stateDir, defaultRegistry()).ok).toBe(true);
    db.close();
  });

  test("run with attachment reaching compaction compiles summary request with attachment blob", async () => {
    const { root, stateDir } = makeEnv("compact");
    writeFileSync(join(root, "pic.png"), PNG_BYTES);
    for (let i = 1; i <= 2; i++) writeFileSync(join(root, `big${i}.txt`), String(i).repeat(2500), "utf8");
    const attachments = [loadOrThrow("pic.png", root, stateDir)];

    let summaryCount = 0;
    let summaryReqMsgs: unknown[] = [];
    let mainTurn = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        summaryCount++;
        summaryReqMsgs = req.body.messages as unknown[];
        return stubTurn({ text: SUMMARY_TEXT, usage: { inputTokens: 100, outputTokens: 30 } });
      }
      mainTurn++;
      if (mainTurn <= 2) {
        return stubTurn({ calls: [{ name: "read_file", args: { path: `big${mainTurn}.txt` } }] });
      }
      return stubTurn({ text: "done after compact" });
    });

    const db = openLog(":memory:");
    const out = await runGraph(db, "att-compact", loopManifest(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attachments,
      provider,
      registry: createRegistry([askUserTool, currentTimeTool, readFileTool, writeFileTool]),
      repeatedCallWarn: 99,
      repeatedCallPause: 99,
      profile: localProfile("http://127.0.0.1:9/v1", {
        imageInput: true,
        instructionFiles: "off",
        governor: { effectiveWindow: 5000, reminderTokens: 500, soonFraction: 0.45, nowFraction: 0.85 },
      }),
    });
    expect(out.status).toBe("succeeded");
    expect(summaryCount).toBe(1);
    expect(summaryReqMsgs).toContainEqual({
      role: "user",
      content: [
        { type: "text", text: "Attached image: pic.png" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BYTES.toString("base64")}` } },
      ],
    });
    expect(readRun(db, "att-compact").some((e) => e.kind === "governor.compacted")).toBe(true);
    const liveKinds = projectedTranscript(db, "att-compact")
      .filter((r) => r.superseded_by === null)
      .map((r) => r.item_kind);
    expect(liveKinds.slice(0, 2)).toEqual(["user_text", "attachment"]);
    expect(liveKinds).toContain("summary");
    expect(auditRun(db, "att-compact", stateDir, defaultRegistry()).ok).toBe(true);
    expect(replayRun(db, "att-compact").status).toBe("succeeded");
    db.close();
  });
});
