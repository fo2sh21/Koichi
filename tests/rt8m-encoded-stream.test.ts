import { afterAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanText } from "../src/context/recall/fts.ts";
import { storeDbBlob } from "../src/core/db-blobs.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { StreamScrubber, registerLoadedSecret, scrubStringWithFlag } from "../src/core/scrub.ts";
import { storeBlob } from "../src/core/state-dir.ts";
import {
  appendTranscript,
  decodeTranscriptItem,
  encodeTranscriptItem,
  loadTranscriptItem,
  scrubTranscriptItem,
} from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const KEY_B64 = "~~~??? " + ["sk", "proj", "SYNTH1234567890abcdef"].join("-");
const B64_KEY = Buffer.from(KEY_B64, "utf8").toString("base64");
const PCT_B64 = encodeURIComponent(B64_KEY);

const KEY2 = ["github", "pat", "SYNTH9876543210abcdefghij"].join("_");
const FULL_PCT_B64 = [...Buffer.from(KEY2, "utf8").toString("base64")]
  .map((c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"))
  .join("");
const DOUBLE_PCT = [...encodeURIComponent(KEY2)].map((c) => (c === "%" ? "%25" : c)).join("");
const B64_OF_PCT = Buffer.from(encodeURIComponent(KEY2), "utf8").toString("base64");

const SK_TAIL = "SYNTH9876543210abcdef";
const SK_KEY = ["sk", "proj", SK_TAIL].join("-");
const SK_B64 = Buffer.from(SK_KEY, "utf8").toString("base64");
const SK_HEX = Buffer.from(SK_KEY, "utf8").toString("hex");

test("URL-encoded base64, double-percent, b64-of-percent, and prefixed percent values are scrubbed", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ev = appendEvent(db, "r", "tool.result", { tool: "web_fetch", ok: true, output: { body: `t=${PCT_B64}` } }, { actor: "tool" });
    expect(ev.payload).not.toContain(PCT_B64);

    const tr = appendTranscript(db, "r", [
      { source: "external", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: `t=${PCT_B64}` } },
    ]);
    const loaded = loadTranscriptItem(db, tr.stored.meta[0]!.blobRef);
    expect(loaded.kind === "tool_result" ? loaded.content : "").not.toContain(PCT_B64);

    expect(cleanText(`t=${PCT_B64}`)).not.toContain(PCT_B64);
    expect(cleanText(`t=${FULL_PCT_B64}`)).not.toContain(FULL_PCT_B64);
    expect(cleanText(`t=${DOUBLE_PCT}`)).not.toContain("SYNTH9876543210abcdefghij");
    expect(cleanText(`t=${B64_OF_PCT}`)).not.toContain(B64_OF_PCT);
    expect(scrubStringWithFlag(`z%73k-proj-${SK_TAIL}`).out).not.toContain(SK_TAIL);

    const once = scrubStringWithFlag(`t=${PCT_B64}`).out;
    expect(scrubStringWithFlag(once).out).toBe(once);
  } finally {
    db.close();
  }
});

test("decode nesting stops strictly at two levels and benign encoded text stays unchanged", () => {
  const tripleB64 = Buffer.from(Buffer.from(SK_B64, "utf8").toString("base64"), "utf8").toString("base64");
  expect(scrubStringWithFlag(`blob ${tripleB64}`).out).toBe(`blob ${tripleB64}`);

  const plainB64 = Buffer.from("ordinary payload without anything sensitive").toString("base64");
  expect(scrubStringWithFlag(`ok ${plainB64}`).out).toBe(`ok ${plainB64}`);
  expect(scrubStringWithFlag("100%20done%20ok").out).toBe("100%20done%20ok");
});

test("reasoning block drops encoded or ANSI-split values and blob stores reject encoded values", () => {
  const db = openLog(":memory:");
  const stateDir = mkdtempSync(join(tmpdir(), "rt8m-blob-"));
  dirs.push(stateDir);
  try {
    startRun(db, "r");
    for (const [label, text] of [
      ["b64", `note ${SK_B64}`],
      ["hex", `note ${SK_HEX}`],
      ["ansi", `note sk-\x1b[31mproj-${SK_TAIL}`],
    ] as const) {
      const res = appendTranscript(db, "r", [
        { source: "model", item: { kind: "assistant", text: "", reasoning: [{ field: "thinking", text }], toolCalls: [] } },
      ]);
      expect(res.stored.reasoningDropped, `drop ${label}`).toBe(true);
      const item = loadTranscriptItem(db, res.stored.meta[0]!.blobRef);
      if (item.kind === "assistant") expect(item.reasoning[0]?.text ?? "").toBe("");
    }
    expect(() => storeDbBlob(db, `payload=${SK_B64}`)).toThrow();
    expect(() => storeDbBlob(db, `payload=${SK_HEX}`)).toThrow();
    expect(() => storeBlob(stateDir, `payload=${SK_B64}`)).toThrow();
    expect(() => storeBlob(stateDir, `payload=${SK_HEX}`)).toThrow();
    expect(() => storeDbBlob(db, "ordinary benign text")).not.toThrow();
    // Fake opaqueHex in a non-assistant item must still be scanned.
    expect(() =>
      storeDbBlob(
        db,
        JSON.stringify({ kind: "tool_result", toolCallId: "c1", ok: true, content: "ok", reasoning: [{ opaqueHex: { signature: SK_HEX } }] }),
      ),
    ).toThrow();
  } finally {
    db.close();
  }
});

test("opaque reasoning signatures (including long random base64) are not scanned in transcript or storeDbBlob", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const longSig = randomBytes(512).toString("base64");
    const embeddedSig = `${randomBytes(64).toString("base64")}${SK_KEY}${randomBytes(64).toString("base64")}`;
    for (const sig of [longSig, embeddedSig]) {
      const item = {
        kind: "assistant" as const,
        text: "thinking done",
        reasoning: [{ field: "thinking" as const, text: "safe note", opaque: { signature: sig } }],
        toolCalls: [],
      };
      const scrubbed = scrubTranscriptItem(item);
      expect(scrubbed.reasoningDropped).toBe(false);
      const encoded = encodeTranscriptItem(scrubbed.item);
      const ref = storeDbBlob(db, encoded);
      const roundTripped = decodeTranscriptItem(encoded);
      expect(ref).toMatch(/^[0-9a-f]{64}$/);
      expect(roundTripped.kind === "assistant" ? roundTripped.reasoning[0]?.opaque?.signature : "").toBe(sig);
    }
  } finally {
    db.close();
  }
});

async function streamThroughRunGraph(chunks: string[]): Promise<string> {
  const base = mkdtempSync(join(tmpdir(), "rt8m-stream-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  let got = "";
  const db = openLog(":memory:");
  try {
    const provider = createStubProvider(() => [
      ...chunks.map((delta) => ({ type: "text" as const, delta })),
      { type: "finish" as const, reason: "stop" as const },
    ]);
    await runGraph(db, "r-str", buildReActGraph({ id: "r-str", prompt: "hi" }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      onDelta: (d) => {
        if (d.stream === "text") got += d.chunk;
      },
    });
    return got;
  } finally {
    db.close();
  }
}

test("StreamScrubber scrubs percent-encoded long loaded values, JSON secret fields, and ANSI splits", async () => {
  const reg = ["REG", "LONG", "VAL", "0123456789", "ABCDEFGHIJ", "KLMNOPQRST", "UVWXYZ"].join("_");
  registerLoadedSecret(reg);
  const pct = [...reg].map((c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  const chunks: string[] = [];
  for (let i = 0; i < pct.length; i += 20) chunks.push(pct.slice(i, i + 20));
  expect(await streamThroughRunGraph(chunks)).not.toContain(pct.slice(0, 30));

  const val = ["SynthStream", "JsonVal12345"].join("");
  const jsonOut = await streamThroughRunGraph(['{"api_key":"', val, '"}']);
  expect(jsonOut).not.toContain(val);
  expect(jsonOut).toBe('{"api_key":"[REDACTED]"}');

  expect(await streamThroughRunGraph(["sk-\x1b[31mproj-", SK_TAIL])).not.toContain(SK_TAIL);

  const safeJson = '{"name":"alice","tokens":12,"note":"ok"}';
  const sc = new StreamScrubber();
  expect(sc.push(safeJson) + sc.flush()).toBe(safeJson);
});
