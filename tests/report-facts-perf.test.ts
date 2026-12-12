import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

function colonInput(n: number): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) lines.push(`m${i}: v v v ${i} w w w ${"y".repeat(10)}`);
  return lines.join("\n");
}

describe("reportFacts perf", () => {
  test("4x input costs < 4x time", () => {
    const small = colonInput(1500);
    const big = colonInput(5750);
    expect(big.length).toBeLessThan(200 * 1024);
    let t0 = performance.now();
    reportFacts(small);
    const smallMs = performance.now() - t0;
    t0 = performance.now();
    reportFacts(big);
    const bigMs = performance.now() - t0;
    expect(bigMs).toBeLessThan(smallMs * 4 + 50);
  });

  test("2 MB colon-shaped input finishes in under 1000 ms", () => {
    const lines: string[] = [];
    let size = 0;
    let i = 0;
    while (size < 2 * 1024 * 1024) {
      const line = `m${i}: v v v ${i} w w w ${"y".repeat(10)}`;
      lines.push(line);
      size += line.length + 1;
      i++;
    }
    const input = lines.join("\n");
    const t0 = performance.now();
    reportFacts(input);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  test("600 KB output keeps a MigrationError line in the last 10 KB", () => {
    const line = 'MigrationError [MIG-AB12]: table "ledger_3f2a" column "settled_at" has 10012345 NULL rows (first bad id 312345)';
    const filler: string[] = [];
    let size = 0;
    let i = 0;
    while (size < 600 * 1024) {
      const f = `filler progress line ${i} heartbeat ok scanning rows`;
      filler.push(f);
      size += f.length + 1;
      i++;
    }
    const output = `${filler.join("\n")}\n${line}\n${filler.slice(0, 20).join("\n")}`;
    expect(output.length).toBeGreaterThan(600 * 1024);
    expect(output.length - output.lastIndexOf(line)).toBeLessThan(10 * 1024);
    expect(reportFacts(output)).toContain(line);
  });
});
