import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript, ingestTranscriptItems } from "../src/core/transcript.ts";

describe("transcript metadata for merged program prompts", () => {
  test("mixed authors keep program and add the scrubbed programText", () => {
    const db = openLog(":memory:");
    try {
      const key = ["sk", "ant", "api03", "A".repeat(60)].join("-");
      const programPart = `program note ${key}`;
      const humanPart = "human words";
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text: `${programPart}\n\n${humanPart}` } }],
        [
          { text: programPart, origin: "human", program: "prog" },
          { text: humanPart, origin: "human" },
        ],
      );
      const meta = stored.meta[0]!;
      expect(meta.program).toBe("prog");
      expect(meta.humanText).toBeUndefined();
      expect(meta.programText).toContain("program note");
      expect(meta.programText).not.toContain(key);
      expect(meta.programText).not.toContain(humanPart);
    } finally {
      db.close();
    }
  });

  test("programText joins program parts with a blank line like humanText", () => {
    const db = openLog(":memory:");
    try {
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text: "first\n\nsecond\n\nmine" } }],
        [
          { text: "first", origin: "human", program: "prog" },
          { text: "second", origin: "human", program: "prog" },
          { text: "mine", origin: "human" },
        ],
      );
      expect(stored.meta[0]?.program).toBe("prog");
      expect(stored.meta[0]?.programText).toBe("first\n\nsecond");
    } finally {
      db.close();
    }
  });

  test("when every part is the program's there is no programText", () => {
    const db = openLog(":memory:");
    try {
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text: "one\n\ntwo" } }],
        [
          { text: "one", origin: "human", program: "prog" },
          { text: "two", origin: "human", program: "prog" },
        ],
      );
      expect(stored.meta[0]?.program).toBe("prog");
      expect(stored.meta[0]).not.toHaveProperty("programText");
    } finally {
      db.close();
    }
  });

  test("the same words from a program and then a person keep their own senders", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      startRun(db, "r2");
      const entry = { source: "user" as const, item: { kind: "user_text" as const, text: "continue" } };
      const fromProgram = ingestTranscriptItems(db, [entry], [{ text: "continue", origin: "human", program: "prog" }]);
      const fromPerson = ingestTranscriptItems(db, [entry], [{ text: "continue", origin: "human" }]);
      appendEvent(db, "r1", "transcript.append", { items: [...fromProgram.meta, ...fromPerson.meta] }, { actor: "kernel" });
      const both = appendTranscript(db, "r2", [entry, entry], "r1").stored.meta;
      expect(both.map((m) => m.program)).toEqual(["prog", undefined]);
      expect(appendTranscript(db, "r2", [entry], "r1").stored.meta[0]?.program).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("handover restores program, programText and humanText together", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      startRun(db, "r2");
      const text = "program note\n\nhuman words\n\nagent nudge";
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text } }],
        [
          { text: "program note", origin: "human", program: "prog" },
          { text: "human words", origin: "human" },
          { text: "agent nudge", origin: "agent" },
        ],
      );
      appendEvent(db, "r1", "transcript.append", { items: stored.meta }, { actor: "kernel" });
      const carried = appendTranscript(db, "r2", [{ source: "user", item: { kind: "user_text", text } }], "r1");
      const meta = carried.stored.meta[0]!;
      expect(meta.program).toBe("prog");
      expect(meta.programText).toBe("program note");
      expect(meta.humanText).toBe("program note\n\nhuman words");
    } finally {
      db.close();
    }
  });
});
