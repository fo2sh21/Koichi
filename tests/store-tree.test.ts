import { describe, test, expect } from "bun:test";
import { encodeTree, parseTree, validEntryName, type TreeEntry } from "../src/core/store/tree.ts";
import { sha256Hex } from "../src/core/state-dir.ts";

const H1 = sha256Hex(Buffer.from("one"));
const H2 = sha256Hex(Buffer.from("two"));
const H3 = sha256Hex(Buffer.from("three"));

function file(name: string, size = 3): TreeEntry {
  return { kind: "f", name, hash: sha256Hex(Buffer.from(name)), size };
}

describe("tree format", () => {
  test("round-trip of all four kinds", () => {
    const entries: TreeEntry[] = [
      { kind: "f", name: "a.txt", hash: H1, size: 3 },
      { kind: "t", name: "sub", hash: H2, size: null },
      { kind: "s", name: "secret.env", hash: null, size: null },
      { kind: "x", name: "big.bin", hash: null, size: null },
    ];
    const buf = encodeTree(entries);
    expect(buf.toString("utf8")).toBe(`f ${H1} 3 a.txt\nx - - big.bin\ns - - secret.env\nt ${H2} - sub`);
    expect(parseTree(buf)).toEqual([
      { kind: "f", name: "a.txt", hash: H1, size: 3 },
      { kind: "x", name: "big.bin", hash: null, size: null },
      { kind: "s", name: "secret.env", hash: null, size: null },
      { kind: "t", name: "sub", hash: H2, size: null },
    ]);
  });

  test("encode sorts by code-unit order and parse accepts sorted input", () => {
    const buf = encodeTree([file("b"), file("a"), file("B")]);
    const names = buf.toString("utf8").split("\n").map((l) => l.split(" ").at(-1));
    expect(names).toEqual(["B", "a", "b"]);
    expect(parseTree(buf).map((e) => e.name)).toEqual(["B", "a", "b"]);
  });

  test("empty tree", () => {
    expect(parseTree(Buffer.alloc(0))).toEqual([]);
    expect(encodeTree([]).length).toBe(0);
    expect(parseTree(encodeTree([]))).toEqual([]);
  });

  test("names with spaces round-trip", () => {
    const entries: TreeEntry[] = [
      { kind: "f", name: "a b  c", hash: H1, size: 1 },
      { kind: "f", name: "trailing ", hash: H2, size: 2 },
    ];
    expect(parseTree(encodeTree(entries))).toEqual([...entries].sort((a, b) => (a.name < b.name ? -1 : 1)));
  });

  test.each(["", ".", "..", "a/b", "a\\b", "a\0b", "a\nb", "a\rb"])(
    "bad name %j rejected by validEntryName, encode and parse",
    (name) => {
      expect(validEntryName(name)).toBe(false);
      expect(() => encodeTree([file(name)])).toThrow();
      const line = `f ${H1} 1 ${name}`;
      expect(() => parseTree(Buffer.from(line, "utf8"))).toThrow();
    },
  );

  test("s and x entries with a hash or size are rejected by encode and parse", () => {
    expect(() => encodeTree([{ kind: "s", name: "a", hash: H1, size: null }])).toThrow();
    expect(() => encodeTree([{ kind: "x", name: "a", hash: null, size: 4 }])).toThrow();
    expect(() => encodeTree([{ kind: "t", name: "a", hash: H1, size: 4 }])).toThrow();
    expect(() => encodeTree([{ kind: "f", name: "a", hash: null, size: 1 }])).toThrow();
    expect(() => encodeTree([{ kind: "f", name: "a", hash: H1, size: null }])).toThrow();
    expect(() => parseTree(Buffer.from(`s ${H1} - a`, "utf8"))).toThrow();
    expect(() => parseTree(Buffer.from("x - 4 a", "utf8"))).toThrow();
    expect(() => parseTree(Buffer.from("s - 4 a", "utf8"))).toThrow();
    expect(() => parseTree(Buffer.from("f - 1 a", "utf8"))).toThrow();
    expect(() => parseTree(Buffer.from(`t - - a`, "utf8"))).toThrow();
  });

  test("parse rejects unsorted and duplicate names", () => {
    const b = `f ${H1} 1 b`;
    const a = `f ${H1} 1 a`;
    expect(() => parseTree(Buffer.from(`${b}\n${a}`, "utf8"))).toThrow(/sorted/);
    expect(() => parseTree(Buffer.from(`${a}\n${a}`, "utf8"))).toThrow();
    expect(() => encodeTree([file("a"), file("a")])).toThrow(/duplicate/);
  });

  test("parse rejects malformed lines", () => {
    const good = `f ${H1} 1 a`;
    const bad = [
      "f",
      "f abc",
      `f ${H1}`,
      `f ${H1} 1`,
      `q ${H1} 1 a`,
      ` f ${H1} 1 a`,
      `f  ${H1} 1 a`,
      `${good}\n`,
      `${good}\n\n${good}`,
      `f ${H1} 01 a`,
      `f ${H1} -1 a`,
      "f - 1 a",
      `t ${H1} 1 a`,
      `f ${H1} 1 `,
    ];
    for (const line of bad) {
      expect(() => parseTree(Buffer.from(line, "utf8"))).toThrow();
    }
  });

  test("parse rejects uppercase and wrong-length hashes", () => {
    expect(() => parseTree(Buffer.from(`f ${H1.toUpperCase()} 1 a`, "utf8"))).toThrow();
    expect(() => parseTree(Buffer.from(`f ${H1.slice(0, 63)} 1 a`, "utf8"))).toThrow();
    expect(() => parseTree(Buffer.from(`f ${H1}0 1 a`, "utf8"))).toThrow();
    expect(() => parseTree(Buffer.from(`t ${H1.slice(0, 32)} - a`, "utf8"))).toThrow();
  });
});
