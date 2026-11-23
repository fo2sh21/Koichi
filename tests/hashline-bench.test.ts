import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRegistry } from "../src/tools/registry.ts";
import { hashlineEditTool } from "../evals/v0/hashline/tools.ts";
import { lineHash, prefixLines } from "../evals/v0/hashline/hash.ts";
import { runBench } from "../evals/v0/hashline/run.ts";
import { startContent, TASKS } from "../evals/v0/hashline/tasks.ts";

describe("hashline bench", () => {
  test("stub run passes every task on both arms", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "lma-hashline-test-"));
    const { report } = await runBench({ providerSpec: "stub", outDir });
    expect(TASKS).toHaveLength(24);
    for (const arm of report.arms) {
      expect(`${arm.arm}: ${JSON.stringify(arm.failReasons)}`).toBe(`${arm.arm}: {}`);
      expect(arm.successes).toBe(24);
    }
  }, 180_000);

  test("hashline_edit refuses a stale hash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-hashline-stale-"));
    writeFileSync(join(dir, "f.txt"), "alpha\nbeta\n");
    const stale = `2:${lineHash("beta")}`;
    writeFileSync(join(dir, "f.txt"), "alpha\nBETA\n");
    await expect(
      hashlineEditTool.run(
        { path: "f.txt", edits: [{ start: stale, content: "ALPHA" }] },
        { projectRoot: dir },
      ),
    ).rejects.toThrow(/hash mismatch/);
  });

  test("hashline tools are absent from the default registry", () => {
    const registry = defaultRegistry();
    expect(registry.tools.has("hashline_edit")).toBe(false);
    expect(registry.byName.read_file.version).toBe("1.0.0");
  });

  test("bench read prefixes match line hashes", () => {
    const start = startContent(TASKS[0]!);
    const first = start.split(/\r?\n/)[0] as string;
    expect(prefixLines(start).split(/\r?\n/)[0]).toBe(`1:${lineHash(first)}|${first}`);
  });
});
