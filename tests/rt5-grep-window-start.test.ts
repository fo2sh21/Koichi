import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pageText } from "../src/context/fold/history.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { contextFileTool } from "../src/tools/context-file.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

test("grep window at the start of the text keeps the matching text", () => {
  const text = "COMPACT_FACT_TOKEN=abc123\n" + "line\n".repeat(200);
  const paged = pageText(text, 6000, { grep: "COMPACT_FACT_TOKEN", around: 30 });

  expect(paged.matches).toBe(1);
  expect(paged.content).toContain("COMPACT_FACT_TOKEN=abc123");
  expect(paged.content).not.toContain("@-1:");
  expect(paged.content.startsWith("@0: ")).toBe(true);
});

test("a second match right after the first still pages correctly", () => {
  const text = "NEEDLE one NEEDLE two " + "x".repeat(100);
  const paged = pageText(text, 6000, { grep: "NEEDLE", around: 5 });

  expect(paged.matches).toBe(2);
  expect(paged.content).toBe("@0: NEEDLE one \n...\n@11: NEEDLE two ");
});

type Out = { exact?: boolean; note?: string; content?: string; source?: string; checkpoint?: string };

test("read-only run_script after checkpoint does not taint context_file", () => {
  const base = mkdtempSync(join(tmpdir(), "rt5-context-file-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const rel = "src/gateway/chain.ts";
    mkdirSync(join(root, "src", "gateway"), { recursive: true });
    const content = "export function readBeforeWriteReason() {\n  return null;\n}\n";
    writeFileSync(join(root, rel), content);
    const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "base", projectRoot: root, stateDir });

    const pid = appendEvent(db, "r", "tool.proposed", {
      tool: "run_script",
      args: { code: "const r = await tools.read_file({ path: 'src/gateway/chain.ts' }); return r.content.length;" },
    }, { actor: "model" }).id;
    appendEvent(db, "r", "tool.result", {
      tool: "run_script",
      proposalId: pid,
      ok: true,
      output: { exitCode: 0, output: `${content.length}\n`, truncated: false },
    }, { actor: "kernel" });

    const out = contextFileTool.run(
      { path: rel, at: 99999 },
      { projectRoot: root, runId: "r", log: db, stateDir },
    ) as Out;

    expect(out.source).toBe("checkpoint");
    expect(out.checkpoint).toContain(`#${ck.seq} base`);
    expect(out.content).toBe(content);
    expect(out.exact).toBe(true);
    expect(out.note).toBeUndefined();
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});
