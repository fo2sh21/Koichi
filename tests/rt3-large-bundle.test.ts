import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keystoreDenyReason } from "../src/tools/run_cmd/keystore-deny.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("a large interpreter script without a needle in reach is not denied", () => {
  const dir = mkdtempSync(join(tmpdir(), "rt3-bundle-"));
  dirs.push(dir);
  writeFileSync(join(dir, "bundle.js"), "console.log(1);\n".repeat(80_000));
  expect(keystoreDenyReason(["node", "bundle.js"], dir)).toBeNull();
  expect(keystoreDenyReason(["python", "big.py"], dir)).toBeNull();
});
