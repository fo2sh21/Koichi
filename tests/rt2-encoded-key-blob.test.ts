import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { hasObject } from "../src/core/store/packs.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

const key = (c: string) => ["sk", "ant", c.repeat(24)].join("-");

test("#184: secrets in UTF-16 or base64 files are secret entries, never blobs", () => {
  const s = scratch("rt2-184");
  const files: Record<string, Buffer> = {
    "le.txt": Buffer.from(`api_key = ${key("a")}\n`, "utf16le"),
    "be.txt": Buffer.from(`api_key = ${key("b")}\n`, "utf16le").swap16(),
    "b64.txt": Buffer.from(`token: ${Buffer.from(key("c")).toString("base64")}\n`),
    "plain.txt": Buffer.from("no secret here\n"),
  };
  for (const [n, b] of Object.entries(files)) writeFileSync(join(s.root, n), b);
  const snap = snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir, noCache: true });
  expect([...snap.skipped.secret].sort()).toEqual(["b64.txt", "be.txt", "le.txt"]);
  for (const n of ["le.txt", "be.txt", "b64.txt"]) expect({ n, stored: hasObject(s.stateDir, sha256Hex(files[n]!)) }).toEqual({ n, stored: false });
  expect(hasObject(s.stateDir, sha256Hex(files["plain.txt"]!))).toBe(true);
});
