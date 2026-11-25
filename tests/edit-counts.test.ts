import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { projectEvent } from "../src/daemon/project.ts";
import { EventItem } from "../src/protocol/events.ts";
import { lineCounts } from "../src/tools/line-counts.ts";
import { writeFileTool, type WriteFileOutput } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("lineCounts", () => {
  test("counts added and removed lines", () => {
    expect(lineCounts("", "a\nb\n")).toEqual({ added: 2, removed: 0 });
    expect(lineCounts("a\nb\n", "")).toEqual({ added: 0, removed: 2 });
    expect(lineCounts("a\nb\nc\n", "a\nb\nc\n")).toEqual({ added: 0, removed: 0 });
    expect(lineCounts("a\nb\nc\n", "a\nX\nc\nd\n")).toEqual({ added: 2, removed: 1 });
    expect(lineCounts("a\nb\nc\nd\n", "b\nd\ne\n")).toEqual({ added: 1, removed: 2 });
    expect(lineCounts("a", "a\n")).toEqual({ added: 0, removed: 0 });
  });

  test("falls back to the changed span when the distance is large", () => {
    const before = Array.from({ length: 5000 }, (_, i) => `x${i}`).join("\n");
    const after = Array.from({ length: 5000 }, (_, i) => `y${i}`).join("\n");
    expect(lineCounts(before, after)).toEqual({ added: 5000, removed: 5000 });
  });
});

describe("write_file edit counts", () => {
  test("a write that adds and removes lines logs counts that the daemon projects", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-edit-counts-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "f.txt"), "one\ntwo\nthree\n");
    const out = (await writeFileTool.run({ path: "f.txt", content: "one\n2\nthree\nfour\n" }, { projectRoot: root, abs: join(root, "f.txt"), stateDir })) as WriteFileOutput;
    expect(out.edit).toEqual({ path: "f.txt", added: 2, removed: 1 });

    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    const ev = appendEvent(db, "r1", "tool.result", { tool: "write_file", ok: true, output: out }, { actor: "tool" });
    const item = projectEvent(ev);
    expect(EventItem.safeParse(item).success).toBe(true);
    expect(item).toMatchObject({ type: "tool_result", edit: { path: "f.txt", added: 2, removed: 1 } });
    db.close();
  });
});
