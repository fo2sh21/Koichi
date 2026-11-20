import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAttachment, MAX_TEXT_CHARS } from "../src/context/attachments.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("attachment image secret scan word-boundary and text-check bypass", () => {
  test("secrets anchored with \\b (sk-ant-, glpat-, xapp-, npm_) after GIF87a or inside PNG chunks are refused", () => {
    const root = mkdtempSync(join(tmpdir(), "rt2-c-att-"));
    dirs.push(root);

    const skKey = ["sk", "ant", "api03", "a".repeat(24)].join("-");
    const glpatKey = ["glpat", "b".repeat(24)].join("-");
    const npmKey = ["npm", "c".repeat(36)].join("_");

    writeFileSync(join(root, "leak1.gif"), `GIF87a${skKey}`, "latin1");
    writeFileSync(join(root, "leak2.gif"), `GIF89a${glpatKey}`, "latin1");

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngChunk = Buffer.from(`tEXt${npmKey}IEND`, "latin1");
    writeFileSync(join(root, "leak3.png"), Buffer.concat([pngHeader, pngChunk]));

    expect(loadAttachment("leak1.gif", { projectRoot: root }).ok).toBe(false);
    expect(loadAttachment("leak2.gif", { projectRoot: root }).ok).toBe(false);
    expect(loadAttachment("leak3.png", { projectRoot: root }).ok).toBe(false);
  });

  test("a .txt file starting with GIF87a still gets the MAX_TEXT_CHARS size cap", () => {
    const root = mkdtempSync(join(tmpdir(), "rt2-c-att-txt-"));
    dirs.push(root);

    writeFileSync(join(root, "huge.txt"), "GIF87a" + "x".repeat(MAX_TEXT_CHARS + 100), "utf8");

    expect(loadAttachment("huge.txt", { projectRoot: root }).ok).toBe(false);
  });
});
