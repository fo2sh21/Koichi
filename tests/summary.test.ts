import { describe, expect, test } from "bun:test";
import { canonicalJson } from "../src/core/jcs.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import {
  SUMMARY_MAX_CHARS,
  SUMMARY_SECTIONS,
  summaryInstruction,
  summaryItemText,
  summaryRequestItems,
  validateSummary,
} from "../src/context/summary.ts";

const BASE =
  "Stop working on the task. Write a summary of the conversation so far that replaces it; you will continue from the summary alone.\n" +
  "Use exactly these sections, each as a level-2 Markdown heading in this order: Goal, Done, Decisions, Files touched, Failed attempts, Open problems, Next.\n" +
  "Copy file paths, error messages, commands and exact values the task needs (codes, ids, names, numbers, settings read from files or outputs) exactly. Under Failed attempts, list what was tried and did not work, and why. Do not call any tool.\n" +
  "Keep the whole summary under 24000 characters; if the earlier summary is already close, compress older detail first.";

function validBody(): string {
  return [
    "## Goal",
    "ship the thing",
    "## Done",
    "wrote code",
    "## Decisions",
    "chose simple",
    "## Files touched",
    "src/a.ts",
    "## Failed attempts",
    "none yet",
    "## Open problems",
    "none",
    "## Next",
    "test it",
  ].join("\n");
}

describe("summaryInstruction", () => {
  test("exact text without previous", () => {
    expect(summaryInstruction()).toBe(BASE);
  });

  test("exact text with previous", () => {
    expect(summaryInstruction("old summary")).toBe(
      `${BASE}\n\nAn earlier summary already covers the start of the run. Merge the new work into it and keep everything in it that is still true:\nold summary`,
    );
  });
});

describe("summaryRequestItems", () => {
  test("leaves items untouched and appends one note, prefix of compile output", () => {
    const items: TranscriptItem[] = [
      { kind: "user_text", text: "do the task" },
      { kind: "assistant", text: "working", reasoning: [], toolCalls: [] },
    ];
    const before = structuredClone(items);
    const req = summaryRequestItems(items);
    expect(items).toEqual(before);
    expect(req).toHaveLength(items.length + 1);
    expect(req.slice(0, items.length)).toEqual(items);
    expect(req[req.length - 1]).toEqual({ kind: "note", text: BASE });
    const prefix = compilePrefix(defaultRegistry());
    const baseMsgs = compile(prefix, items, { passBack: "none" }).body.messages as unknown[];
    const reqMsgs = compile(prefix, req, { passBack: "none" }).body.messages as unknown[];
    expect(reqMsgs.length).toBe(baseMsgs.length + 1);
    for (let i = 0; i < baseMsgs.length; i++) {
      expect(canonicalJson(reqMsgs[i])).toBe(canonicalJson(baseMsgs[i]));
    }
  });
});

describe("validateSummary", () => {
  test("valid summary passes, trimmed", () => {
    const out = validateSummary(`\n  ${validBody()}\n`);
    expect(out).toEqual({ ok: true, text: validBody() });
  });

  test("empty fails", () => {
    expect(validateSummary("")).toEqual({ ok: false, reason: "empty" });
    expect(validateSummary("   \n  ")).toEqual({ ok: false, reason: "empty" });
  });

  test("over the limit fails", () => {
    expect(validateSummary("x".repeat(SUMMARY_MAX_CHARS + 1))).toEqual({ ok: false, reason: "too long" });
  });

  test("each missing section fails with its name", () => {
    for (const section of SUMMARY_SECTIONS) {
      const body = validBody()
        .split("\n")
        .filter((l) => l !== `## ${section}`)
        .join("\n");
      expect(validateSummary(body)).toEqual({ ok: false, reason: `missing section: ${section}` });
    }
  });

  test("trailing spaces after a heading still count", () => {
    expect(validateSummary(validBody().replace("## Files touched", "## files touched  ")).ok).toBe(true);
  });
});

describe("summaryItemText", () => {
  test("exact output with en dash", () => {
    expect(summaryItemText("done", 4, 9)).toBe(
      "done\n\n(This summary replaces events 4–9 of the run log.)",
    );
  });
});
