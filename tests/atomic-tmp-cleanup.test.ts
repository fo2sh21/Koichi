import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTmpThenRename, type AtomicFsOps } from "../src/core/state-dir.ts";

const scratchDirs: string[] = [];
afterAll(() => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): string {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), `lma-tmp-${process.pid}-${name}-`)));
  scratchDirs.push(dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function tmpLeftovers(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(".tmp") || f.includes(".tmp-"));
}

describe("#8 writeTmpThenRename leaves no .tmp behind", () => {
  test("success writes the target and leaves no tmp", () => {
    const dir = scratch("ok");
    const tmp = join(dir, ".tmp-write");
    const target = join(dir, "final.txt");
    writeTmpThenRename(tmp, target, Buffer.from("data", "utf8"), 0o600);
    expect(existsSync(target)).toBe(true);
    expect(tmpLeftovers(dir)).toEqual([]);
  });

  for (const failing of ["write", "fsync", "close", "rename"] as const) {
    test(`${failing} failure unlinks the tmp`, () => {
      const dir = scratch(failing);
      const tmp = join(dir, ".tmp-write");
      const target = join(dir, "final.txt");
      const boom = new Error(`boom-${failing}`);
      const ops: Partial<AtomicFsOps> = {};
      if (failing === "write") ops.writeSync = () => { throw boom; };
      if (failing === "fsync") ops.fsyncSync = () => { throw boom; };
      if (failing === "close") ops.closeSync = () => { throw boom; };
      if (failing === "rename") ops.renameSync = () => { throw boom; };
      expect(() => writeTmpThenRename(tmp, target, Buffer.from("data", "utf8"), 0o600, ops)).toThrow("boom-");
      expect(existsSync(tmp)).toBe(false);
      expect(existsSync(target)).toBe(false);
      expect(tmpLeftovers(dir)).toEqual([]);
    });
  }
});

describe("#8 write_file unlinks its tmp when close fails", () => {
  test("close failure throws and leaves no .write-*.tmp", async () => {
    const fsActual = await import("node:fs");
    const realCloseSync = fsActual.closeSync;
    let failNextClose = false;
    mock.module("node:fs", () => ({
      ...fsActual,
      closeSync: ((fd: number) => {
        if (failNextClose) {
          failNextClose = false;
          throw new Error("boom-close");
        }
        return realCloseSync(fd);
      }) as typeof fsActual.closeSync,
    }));
    const { writeFileTool } = await import("../src/tools/write_file.ts");
    const dir = scratch("writetool");
    const out = writeFileTool.run({ path: "ok.txt", content: "fine" }, { projectRoot: dir }) as { path: string };
    expect(out.path).toBe("ok.txt");
    expect(tmpLeftovers(dir)).toEqual([]);
    failNextClose = true;
    expect(() => writeFileTool.run({ path: "doomed.txt", content: "x" }, { projectRoot: dir })).toThrow(/boom-close/);
    expect(existsSync(join(dir, "doomed.txt"))).toBe(false);
    expect(tmpLeftovers(dir)).toEqual([]);
    mock.restore();
  });
});
