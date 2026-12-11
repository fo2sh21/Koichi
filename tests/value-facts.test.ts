import { describe, expect, test } from "bun:test";
import { valueFacts } from "../src/context/fold/value-facts.ts";

function heartbeat(): string {
  const lines: string[] = [];
  for (let i = 0; i < 40; i++) {
    lines.push(`[t+${String(i).padStart(4, "0")}.${i % 10}s] worker-${(i % 3) + 1} heartbeat ok rss=${150 + i}MB gc_pauses=${i % 9} conns=${40 + (i % 7)} backlog=${20 + (i % 11)}`);
  }
  lines.push("[t+0038.1s] gc sample p50_latency_ms=555");
  lines.push("[t+0052.2s] worker-1 sample error_rate=0.020");
  lines.push("[t+0067.7s] worker-3 sample queue_depth=6773");
  return lines.join("\n");
}

describe("valueFacts", () => {
  test("keeps values printed once from the heartbeat fixture", () => {
    const facts = valueFacts(heartbeat());
    expect(facts).toEqual(["p50_latency_ms=555", "error_rate=0.020", "queue_depth=6773"]);
    for (const noise of ["rss", "gc_pauses", "conns", "backlog"]) {
      expect(facts.every((f) => !f.startsWith(`${noise}=`))).toBe(true);
    }
  });

  test("keeps the exact printed text for units and decimals", () => {
    expect(valueFacts("p50=123ms")).toEqual(["p50=123ms"]);
    expect(valueFacts("error_rate=0.020")).toEqual(["error_rate=0.020"]);
    expect(valueFacts("v=-3")).toEqual(["v=-3"]);
    expect(valueFacts("share=4.5%")).toEqual(["share=4.5%"]);
    expect(valueFacts("rss=166MB")).toEqual(["rss=166MB"]);
  });

  test("a colon separator returns key=value", () => {
    expect(valueFacts("key: 12")).toEqual(["key=12"]);
  });

  test("caps the number of facts", () => {
    const out = Array.from({ length: 10 }, (_, i) => `k${i}=${i}`).join("\n");
    expect(valueFacts(out)).toHaveLength(8);
    expect(valueFacts(out, 2)).toEqual(["k0=0", "k1=1"]);
  });

  test("empty output yields no facts", () => {
    expect(valueFacts("")).toEqual([]);
  });

  test("rejects partial tokens", () => {
    expect(valueFacts("version=1.2.3")).toEqual([]);
    expect(valueFacts("commit=1a2b3c")).toEqual([]);
    expect(valueFacts("at tests/x.test.ts:18:38")).toEqual([]);
  });

  test("trailing sentence period still yields the value", () => {
    expect(valueFacts("error_rate=0.020.")).toEqual(["error_rate=0.020"]);
  });
});
