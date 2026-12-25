import { expect, test } from "bun:test";
import { withFullOutput } from "../src/context/recall/full-output.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { capEventOutput } from "../src/graph/engine/event-output-cap.ts";
import { contextExpandTool } from "../src/tools/context.ts";
import { historyExpandTool, historyFindTool } from "../src/tools/history.ts";
import { call, userSays } from "./recall-helpers.ts";

const rows = Array.from({ length: 12_000 }, (_, i) => `row ${i} ${"x".repeat(20)}${i === 6000 ? " MIDDLE_NEEDLE" : ""}`).join("\n");

function setup(output: unknown) {
  const db = openLog(":memory:");
  startRun(db, "r");
  userSays(db, "r", "run the generator");
  const recorded = capEventOutput(db, output);
  expect(JSON.stringify(recorded)).toContain("full output in blob");
  const seq = call(db, "r", "c1", "run_cmd", { command: "node gen.mjs" }, recorded as Record<string, unknown>, "short");
  return { db, seq, ctx: { projectRoot: ".", runId: "r", log: db } };
}

for (const [name, output] of [
  ["an object", { exitCode: 0, stdout: rows, stderr: "" }],
  ["plain text", rows],
  ["a list", rows.split("\n")],
] as const) {
  test(`the dropped middle of ${name} is found by expand and by search`, () => {
    const { db, seq, ctx } = setup(output);
    try {
      const o = contextExpandTool.run({ handle: `o${seq}`, grep: "MIDDLE_NEEDLE" }, ctx) as { matches: number; content: string };
      expect(o.matches).toBe(1);
      expect(o.content).toContain("row 6001 ");
      const f = contextExpandTool.run({ handle: "f1", grep: "MIDDLE_NEEDLE" }, ctx) as { matches: number };
      expect(f.matches).toBe(1);
      const h = historyExpandTool.run({ seq, grep: "MIDDLE_NEEDLE" }, ctx) as { matches: number };
      expect(h.matches).toBe(1);
      const found = historyFindTool.run({ text: "MIDDLE_NEEDLE" }, ctx) as { outputs: string[] };
      expect(found.outputs).toHaveLength(1);
      expect(found.outputs[0]).toContain("MIDDLE_NEEDLE");
    } finally {
      db.close();
    }
  });
}

test("a secret in the dropped middle stays hidden, and text outside ASCII is still found", () => {
  const key = ["ghp", "Q7w8E9r0T1y2U3i4O5p6A7s8D9f0G1h2J3k4"].join("_");
  const text = Array.from({ length: 20_000 }, (_, i) => `é😀 ${i} ünï${i === 10_000 ? ` MIDDLE_NEEDLE ${key}` : ""}`).join("\n");
  for (const output of [text, { exitCode: 0, stdout: text, stderr: text }]) {
    const { db, seq, ctx } = setup(output);
    try {
      const answers = [
        contextExpandTool.run({ handle: `o${seq}`, grep: "MIDDLE_NEEDLE" }, ctx),
        historyExpandTool.run({ seq, grep: "MIDDLE_NEEDLE" }, ctx),
        historyFindTool.run({ text: "MIDDLE_NEEDLE" }, ctx),
      ].map((a) => JSON.stringify(a));
      for (const a of answers) {
        expect(a).toContain("MIDDLE_NEEDLE");
        expect(a).not.toContain(key);
      }
    } finally {
      db.close();
    }
  }
});

test("a marker copied into other output does not bring in that blob", () => {
  const { db } = setup({ exitCode: 0, stdout: rows, stderr: "" });
  try {
    const source = readRun(db, "r").find((e) => e.kind === "tool.result")!;
    const mark = /\\n\[… \d+ bytes dropped; full output in blob [0-9a-f]{64}\]\\n/.exec(source.payload)![0].replaceAll("\\n", "\n");
    const { id, seq } = appendEvent(db, "r", "tool.result", { tool: "read_file", ok: true, output: { content: `hello${mark}bye` } }, { actor: "kernel" });
    const forged = readRun(db, "r").find((e) => e.seq === seq)!;
    expect(forged.id).toBe(id);
    expect(withFullOutput(db, forged)).toBe(forged);
  } finally {
    db.close();
  }
});
