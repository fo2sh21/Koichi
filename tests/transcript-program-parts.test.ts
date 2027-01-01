import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { readProgramParts } from "../src/core/program-attribution.ts";
import { appendTranscript, ingestTranscriptItems } from "../src/core/transcript.ts";

describe("transcript metadata for prompts merged from several programs", () => {
  test("more than one program keeps program and programText and adds programParts in order", () => {
    const db = openLog(":memory:");
    try {
      const key = ["sk", "ant", "api03", "B".repeat(60)].join("-");
      const entries = [
        { text: `first note ${key}`, origin: "human" as const, program: "prog" },
        { text: "second note", origin: "human" as const, program: "prog" },
        { text: "other words", origin: "human" as const, program: "prog2" },
        { text: "human words", origin: "human" as const },
      ];
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text: entries.map((p) => p.text).join("\n\n") } }],
        entries,
      );
      const meta = stored.meta[0]!;
      expect(meta.program).toBe("prog");
      expect(meta.programText).toContain("first note");
      expect(meta.programText).toContain("second note");
      expect(meta.programText).not.toContain(key);
      expect(meta.programText).not.toContain("other words");
      expect(meta.programText).not.toContain("human words");
      expect(meta.programParts).toBeDefined();
      expect(meta.programParts!.map((p) => p.program)).toEqual(["prog", "prog", "prog2"]);
      expect(meta.programParts![0]!.text).toContain("first note");
      expect(meta.programParts![0]!.text).not.toContain(key);
      expect(meta.programParts![1]!.text).toBe("second note");
      expect(meta.programParts![2]!.text).toBe("other words");
      expect(meta.programText).toBe(`${meta.programParts![0]!.text}\n\n${meta.programParts![1]!.text}`);
      expect(JSON.stringify(meta.programParts)).not.toContain("human words");
    } finally {
      db.close();
    }
  });

  test("one program leaves programParts out", () => {
    const db = openLog(":memory:");
    try {
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text: "one\n\ntwo\n\nmine" } }],
        [
          { text: "one", origin: "human", program: "prog" },
          { text: "two", origin: "human", program: "prog" },
          { text: "mine", origin: "human" },
        ],
      );
      expect(stored.meta[0]?.program).toBe("prog");
      expect(stored.meta[0]?.programText).toBe("one\n\ntwo");
      expect(stored.meta[0]).not.toHaveProperty("programParts");
    } finally {
      db.close();
    }
  });

  test("handover restores programParts together with program and programText", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      startRun(db, "r2");
      const text = "first\n\nsecond\n\nhuman words";
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text } }],
        [
          { text: "first", origin: "human", program: "prog" },
          { text: "second", origin: "human", program: "prog2" },
          { text: "human words", origin: "human" },
        ],
      );
      const original = stored.meta[0]!.programParts;
      expect(original).toBeDefined();
      appendEvent(db, "r1", "transcript.append", { items: stored.meta }, { actor: "kernel" });
      const carried = appendTranscript(db, "r2", [{ source: "user", item: { kind: "user_text", text } }], "r1").stored.meta[0]!;
      expect(carried.program).toBe("prog");
      expect(carried.programText).toBe("first");
      expect(carried.programParts).toEqual(original!);
      expect(carried.programParts).not.toBe(original);
    } finally {
      db.close();
    }
  });

  test("malformed stored programParts are not carried", () => {
    expect(readProgramParts(undefined)).toBeUndefined();
    expect(readProgramParts([])).toBeUndefined();
    expect(readProgramParts([{ program: "prog" }])).toBeUndefined();
    expect(readProgramParts([{ program: "", text: "x" }])).toBeUndefined();
    expect(readProgramParts("nope")).toBeUndefined();
    expect(readProgramParts([{ program: "prog", text: "x" }])).toEqual([{ program: "prog", text: "x" }]);
  });
});
