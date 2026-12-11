import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { checkedGist } from "../src/context/gist-check.ts";
import { deriveProbes, FACTS_HEADING, runProbes } from "../src/context/probe-gate.ts";
import { buildSourcePool } from "../src/context/source-check.ts";

function probeOutput(): string {
  const lines: string[] = [];
  for (let i = 0; i < 40; i++) {
    lines.push(`[t+${String(i).padStart(4, "0")}.${i % 10}s] heartbeat ok rss=${150 + i}MB gc_pauses=${i % 9} conns=${40 + (i % 7)} backlog=${20 + (i % 11)}`);
  }
  lines.push("[t+0038.1s] gc sample p50_latency_ms=555");
  lines.push("[t+0052.2s] worker-1 sample error_rate=0.020");
  lines.push("[t+0067.7s] worker-3 sample queue_depth=6773");
  return lines.join("\n");
}

const EXPECTED = ["p50_latency_ms=555", "error_rate=0.020", "queue_depth=6773"];

function maskedItems(): { items: TranscriptItem[]; original: TranscriptItem } {
  const original: TranscriptItem = { kind: "tool_result", toolCallId: "c1", ok: true, content: JSON.stringify({ exitCode: 0, output: probeOutput() }) };
  const stub = "Output of run_cmd hidden to save context (9999 characters, succeeded). Run the call again if you need it.";
  const items: TranscriptItem[] = [
    { kind: "user_text", text: "run probe" },
    { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "run_cmd", args: { command: "bun run probe" } }] },
    {
      kind: "tool_result",
      toolCallId: "c1",
      ok: true,
      content: stub,
      masked: { tool: "run_cmd", args: { command: "bun run probe" }, chars: (original as { content: string }).content.length, blobRef: "blob:orig" },
    },
  ];
  return { items, original };
}

describe("probe gate value probes", () => {
  test("deriveProbes resolves the masked output into one probe per single-occurrence value", () => {
    const { items, original } = maskedItems();
    const probes = deriveProbes(items, (ref) => (ref === "blob:orig" ? original : null));
    expect(probes.filter((p) => p.name === "value").map((p) => p.value)).toEqual(EXPECTED);
  });

  test("runProbes misses a summary without the values and finds separator variants", () => {
    const { items, original } = maskedItems();
    const probes = deriveProbes(items, (ref) => (ref === "blob:orig" ? original : null));
    const missing = runProbes("The values were not recovered.", probes);
    expect(missing.filter((p) => p.name === "value").every((p) => !p.found)).toBe(true);
    const stated = runProbes("Results: p50_latency_ms=555, error_rate: 0.020 and queue_depth 6773.", probes);
    expect(stated.filter((p) => p.name === "value").every((p) => p.found)).toBe(true);
  });

  test("checkedGist attaches dropped values under the facts heading", async () => {
    const { items, original } = maskedItems();
    const pool = buildSourcePool([], items);
    const thin = "## Summary\nThe run completed.";
    const out = await checkedGist({
      items,
      span: { seqFrom: 1, seqTo: 3 },
      pool,
      resolve: (ref) => (ref === "blob:orig" ? original : null),
      write: async () => thin,
    });
    expect(out.text).toContain(`${FACTS_HEADING}\n- Value printed once: p50_latency_ms=555`);
    expect(out.text).toContain("- Value printed once: error_rate=0.020");
    expect(out.text).toContain("- Value printed once: queue_depth=6773");
  });

  test("a shorter key does not match inside a longer key", () => {
    const probes = [{ name: "value" as const, value: "rate=0.020" }];
    expect(runProbes("error_rate=0.020", probes)[0]!.found).toBe(false);
    expect(runProbes("rate=0.020", probes)[0]!.found).toBe(true);
  });
});
