import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listTreeFiles } from "../src/core/store/diff.ts";
import { hasObject, readObject } from "../src/core/store/packs.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `m5rt3-stale-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function simulateCrossProcessGcRewrite(stateDir: string): void {
  const packsDir = join(stateDir, "objects", "packs");
  const packs = readdirSync(packsDir).filter((f) => f.endsWith(".pack"));
  packs.forEach((p, i) => copyFileSync(join(packsDir, p), join(packsDir, `gc-rewritten-${i}.pack`)));
  for (const p of packs) unlinkSync(join(packsDir, p));
}

test("m5 rt3 #195: readObject recovers after a cross-process GC pack rewrite (stale in-memory index)", () => {
  const { root, stateDir } = scratch("read");
  writeFileSync(join(root, "f.txt"), "hello-data");
  const snap = snapshotWorkspace({ rootReal: root, stateDir });
  const files = listTreeFiles(stateDir, snap.treeRef);
  const hash = files.find((f) => f.rel === "f.txt")!.hash!;
  expect(hasObject(stateDir, hash)).toBe(true);

  const packsDir = join(stateDir, "objects", "packs");
  const packs = readdirSync(packsDir).filter((f) => f.endsWith(".pack"));
  expect(packs.length).toBeGreaterThan(0);
  simulateCrossProcessGcRewrite(stateDir);

  const current = readdirSync(packsDir).filter((f) => f.endsWith(".pack"));
  expect(current.length).toBe(packs.length);

  const obj = readObject(stateDir, hash);
  expect(obj.kind).toBe("blob");
  expect(obj.data.toString("utf8")).toBe("hello-data");
});
