import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAttachment } from "../src/context/attachments.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("attachment image magic-byte secret bypass", () => {
  test("a .txt file starting with GIF87a and containing a secret value is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "rt1-attach-"));
    dirs.push(root);
    const secret = ["AKIA", "0".repeat(16)].join("");
    writeFileSync(join(root, "notes.txt"), `GIF87a\naws_key=${secret}\n`, "utf8");

    const res = loadAttachment("notes.txt", { projectRoot: root });
    expect(res.ok).toBe(false);
  });
});
