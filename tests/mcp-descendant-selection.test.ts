import { describe, expect, test } from "bun:test";
import { selectDescendants, type ProcessRow } from "../src/outside/windows-orphans.ts";

const at = (startedAt: number, rows: ProcessRow[]) => selectDescendants(rows, 1, startedAt).map((c) => c.pid);

describe("descendant selection rejects reused process ids", () => {
  test("an old child of the root with a new grandchild chooses neither", () => {
    const rows: ProcessRow[] = [
      { pid: 2, parentPid: 1, createdAt: 500 },
      { pid: 3, parentPid: 2, createdAt: 1_500 },
      { pid: 4, parentPid: 1, createdAt: 1_200 },
    ];
    expect(at(1_000, rows)).toEqual([4]);
  });

  test("an old row under one of our real children with a new grandchild chooses neither", () => {
    const rows: ProcessRow[] = [
      { pid: 2, parentPid: 1, createdAt: 1_000 },
      { pid: 3, parentPid: 2, createdAt: 900 },
      { pid: 4, parentPid: 3, createdAt: 1_400 },
      { pid: 5, parentPid: 2, createdAt: 1_300 },
    ];
    expect(at(1_000, rows)).toEqual([2, 5]);
  });

  test("an unknown creation time is not chosen and not followed", () => {
    const rows: ProcessRow[] = [
      { pid: 2, parentPid: 1, createdAt: null },
      { pid: 3, parentPid: 2, createdAt: 1_500 },
      { pid: 4, parentPid: 1, createdAt: Number.NaN },
      { pid: 5, parentPid: 4, createdAt: 1_600 },
      { pid: 6, parentPid: 1, createdAt: 1_100 },
    ];
    expect(at(1_000, rows)).toEqual([6]);
  });

  test("a normal three-level chain is chosen with slack at every level", () => {
    const rows: ProcessRow[] = [
      { pid: 2, parentPid: 1, createdAt: 1_000 },
      { pid: 3, parentPid: 2, createdAt: 1_050 },
      { pid: 4, parentPid: 3, createdAt: 1_100 },
    ];
    expect(selectDescendants(rows, 1, 1_000)).toEqual([
      { pid: 2, createdAt: 1_000 },
      { pid: 3, createdAt: 1_050 },
      { pid: 4, createdAt: 1_100 },
    ]);
  });
});
