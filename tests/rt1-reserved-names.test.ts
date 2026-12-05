import { afterAll, expect, test } from "bun:test";
import { sha256Hex } from "../src/core/state-dir.ts";
import { writePack } from "../src/core/store/packs.ts";
import { checkOpPath, windowsUnsafeName } from "../src/core/store/restore-paths.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";
import { encodeTree, type TreeEntry } from "../src/core/store/tree.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

const hostile = ["NUL", "COM1", "AUX", "CON", "PRN", "LPT1", "nul.txt", "Con .log", "evil:secret", "trailing.", "trailing ", "a?b"];

function putTree(stateDir: string, entries: TreeEntry[]): string {
  const data = encodeTree(entries);
  writePack(stateDir, "tree", [{ hash: sha256Hex(data), kind: "tree", data }]);
  return sha256Hex(data);
}

function blob(stateDir: string, name: string, text: string): TreeEntry {
  const data = Buffer.from(text);
  writePack(stateDir, "blob", [{ hash: sha256Hex(data), kind: "blob", data }]);
  return { kind: "f", name, hash: sha256Hex(data), size: data.length };
}

test("#177: Windows device names, stream colons and trailing dots are unsafe names", () => {
  for (const n of hostile) expect({ n, unsafe: windowsUnsafeName(n) }).toEqual({ n, unsafe: true });
  for (const n of ["file.txt", "console", "COM10", "LPT", "nullable.ts", ".env.example"]) {
    expect({ n, unsafe: windowsUnsafeName(n) }).toEqual({ n, unsafe: false });
  }
});

test("#177: a Windows restore leaves unsafe names unrestored instead of writing them", () => {
  const s = scratch("rt1-177-plan");
  const now = putTree(s.stateDir, []);
  const sub = putTree(s.stateDir, [blob(s.stateDir, "AUX", "x")]);
  const target = putTree(s.stateDir, [
    blob(s.stateDir, "NUL", "a"),
    blob(s.stateDir, "evil:secret", "b"),
    { kind: "t", name: "lib", hash: sub, size: null },
    blob(s.stateDir, "ok.txt", "c"),
  ]);
  const plan = planRestore(s.stateDir, now, target, { caseInsensitive: false, windowsNames: true });
  expect(plan.ops.map((o) => o.path)).toEqual(["ok.txt"]);
  expect(plan.notRestored).toEqual(["NUL", "evil:secret", "lib/AUX"]);
});

test("#177: case twins are never both written on a case-insensitive root", () => {
  const s = scratch("rt1-177-twins");
  const keep = blob(s.stateDir, "Foo", "kept");
  const now = putTree(s.stateDir, [keep]);
  const target = putTree(s.stateDir, [blob(s.stateDir, "Foo", "content-0"), blob(s.stateDir, "foo", "content-1"), blob(s.stateDir, "ok", "c")]);
  const plan = planRestore(s.stateDir, now, target, { caseInsensitive: true, windowsNames: false });
  expect(plan.ops.map((o) => o.path)).toEqual(["ok"]);
  expect(plan.notRestored).toEqual(["Foo", "foo"]);
});

test.skipIf(process.platform !== "win32")("#177: the apply-time path gate refuses unsafe names on Windows", () => {
  const s = scratch("rt1-177-gate");
  for (const n of hostile) expect(() => checkOpPath(s.root, `dir/${n}`, { stateDir: s.stateDir })).toThrow(/not allowed on Windows/);
});
