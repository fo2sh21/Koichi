import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readObject } from "../src/core/store/packs.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { parseTree } from "../src/core/store/tree.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `lma-rt3-floor-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

// Content is deliberately NOT secret-shaped, so only the floor-name rule can
// exclude these files. A trailing space does not change what the file is.
test("trailing-space floor names (.env, id_rsa) are excluded, not stored as blobs", () => {
  const { root, stateDir } = scratch("space");
  writeFileSync(join(root, ".env "), "PORT=3000\n");
  writeFileSync(join(root, "id_rsa "), "PORT=3000\n");
  writeFileSync(join(root, ".env"), "PORT=3000\n");
  const snap = snapshotWorkspace({ rootReal: root, stateDir });
  const entries = parseTree(readObject(stateDir, snap.treeRef).data);
  const byName = new Map(entries.map((e) => [e.name, e.kind]));
  expect(byName.get(".env")).toBe("x");
  expect(byName.get(".env ")).toBe("x");
  expect(byName.get("id_rsa ")).toBe("x");
});
