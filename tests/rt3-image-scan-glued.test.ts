import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAttachment } from "../src/context/attachments.ts";

const glpat = ["glpat-", "A".repeat(20)].join("");
const skAnt = ["sk-ant-", "B".repeat(20)].join("");

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF_MAGIC = Buffer.from("GIF87a", "ascii");
const WEBP_MAGIC = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([1, 2, 3, 4]),
  Buffer.from("WEBP", "ascii"),
]);
const GLUE = Buffer.from("X", "ascii");

function attach(root: string, name: string, data: Buffer) {
  writeFileSync(join(root, name), data);
  return loadAttachment(name, { projectRoot: root });
}

test("word-char glued to a value defeats the image scan (png/jpg/gif/webp)", () => {
  const root = mkdtempSync(join(tmpdir(), "r3c-img-"));
  const cases: [string, Buffer][] = [
    ["glued.png", Buffer.concat([PNG_MAGIC, GLUE, Buffer.from(glpat, "latin1")])],
    ["glued.jpg", Buffer.concat([JPG_MAGIC, GLUE, Buffer.from(glpat, "latin1")])],
    ["glued.gif", Buffer.concat([GIF_MAGIC, GLUE, Buffer.from(glpat, "latin1")])],
    ["glued.webp", Buffer.concat([WEBP_MAGIC, GLUE, Buffer.from(glpat, "latin1")])],
    ["chunk.png", Buffer.concat([PNG_MAGIC, Buffer.from("sCAL" + skAnt, "latin1")])],
  ];
  const admitted: string[] = [];
  for (const [name, data] of cases) {
    const r = attach(root, name, data);
    if (r.ok) admitted.push(name);
  }
  expect(admitted).toEqual([]);
});

test("controls: value at the body-slice start is still refused", () => {
  const root = mkdtempSync(join(tmpdir(), "r3c-img-"));
  const png = attach(root, "ctl.png", Buffer.concat([PNG_MAGIC, Buffer.from(glpat, "latin1")]));
  const gif = attach(root, "ctl.gif", Buffer.concat([GIF_MAGIC, Buffer.from(glpat, "latin1")]));
  expect(png.ok).toBe(false);
  expect(gif.ok).toBe(false);
});
