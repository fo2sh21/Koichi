import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listTreeFiles } from "../src/core/store/diff.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `m5rt3-utf32-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function utf32le(s: string, bom: boolean): Buffer {
  const out = Buffer.alloc(s.length * 4 + (bom ? 4 : 0));
  let o = 0;
  if (bom) {
    out.writeUInt32LE(0x0000feff, 0);
    o = 4;
  }
  for (let i = 0; i < s.length; i++) {
    out.writeUInt32LE(s.charCodeAt(i), o + i * 4);
  }
  return out;
}

test("m5 rt3 #196: a UTF-32LE-encoded secret is classified secret, not stored as a blob", () => {
  const { root, stateDir } = scratch("le");
  const key = ["sk", "ant", "a".repeat(24)].join("-");
  writeFileSync(join(root, "note.txt"), utf32le(`token = ${key}\n`, true));
  const snap = snapshotWorkspace({ rootReal: root, stateDir });
  expect(snap.skipped.secret).toEqual(["note.txt"]);
  const files = listTreeFiles(stateDir, snap.treeRef);
  expect(files.some((f) => f.rel === "note.txt")).toBe(false);
});

test("m5 rt3 #196: b: a UTF-32BE-encoded secret is classified secret, not stored as a blob", () => {
  const { root, stateDir } = scratch("be");
  const key = ["ghp_", "B".repeat(36)].join("");
  const s = `token = ${key}\n`;
  const out = Buffer.alloc(s.length * 4);
  for (let i = 0; i < s.length; i++) out.writeUInt32BE(s.charCodeAt(i), i * 4);
  writeFileSync(join(root, "note.txt"), out);
  const snap = snapshotWorkspace({ rootReal: root, stateDir });
  expect(snap.skipped.secret).toEqual(["note.txt"]);
  const files = listTreeFiles(stateDir, snap.treeRef);
  expect(files.some((f) => f.rel === "note.txt")).toBe(false);
});
