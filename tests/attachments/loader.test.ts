import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAttachment, MAX_IMAGE_BYTES, MAX_TEXT_CHARS } from "../../src/context/attachments.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lma-attach-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF87_BYTES = Buffer.from("GIF87a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const GIF89_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const WEBP_BYTES = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBP"), Buffer.from([0, 0])]);

describe("loadAttachment image detection", () => {
  test("detects PNG, JPEG, GIF and WebP from tiny magic-byte buffers", () => {
    const root = makeTempDir("img");
    mkdirSync(join(root, "nested"));
    const cases: [string, Buffer, string][] = [
      ["nested/a.png", PNG_BYTES, "image/png"],
      ["b.jpg", JPEG_BYTES, "image/jpeg"],
      ["c87.gif", GIF87_BYTES, "image/gif"],
      ["c89.gif", GIF89_BYTES, "image/gif"],
      ["d.webp", WEBP_BYTES, "image/webp"],
    ];
    for (const [rel, buf, mime] of cases) {
      writeFileSync(join(root, rel), buf);
      const res = loadAttachment(rel, { projectRoot: root });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.part).toEqual({
          name: rel.split("/").pop()!,
          media: "image",
          mime,
          bytes: buf.byteLength,
        });
        expect(res.content.equals(buf)).toBe(true);
      }
    }
  });

  test("wrong extension is still detected by magic bytes", () => {
    const root = makeTempDir("wrong-ext");
    writeFileSync(join(root, "disguised.txt"), PNG_BYTES);
    writeFileSync(join(root, "also.json"), JPEG_BYTES);
    writeFileSync(join(root, "not-a-png.png"), "just plain text");

    const png = loadAttachment("disguised.txt", { projectRoot: root });
    expect(png.ok).toBe(true);
    if (png.ok) {
      expect(png.part.media).toBe("image");
      expect(png.part.mime).toBe("image/png");
    }

    const jpg = loadAttachment("also.json", { projectRoot: root });
    expect(jpg.ok).toBe(true);
    if (jpg.ok) {
      expect(jpg.part.media).toBe("image");
      expect(jpg.part.mime).toBe("image/jpeg");
    }

    const txt = loadAttachment("not-a-png.png", { projectRoot: root });
    expect(txt.ok).toBe(true);
    if (txt.ok) {
      expect(txt.part.media).toBe("text");
      expect(txt.part.mime).toBe("text/plain");
    }
  });
});

describe("loadAttachment text and unsupported types", () => {
  test("loads text, markdown and JSON with expected mime types", () => {
    const root = makeTempDir("text");
    writeFileSync(join(root, "notes.txt"), "hello world", "utf8");
    writeFileSync(join(root, "doc.md"), "# heading", "utf8");
    writeFileSync(join(root, "doc2.markdown"), "# heading 2", "utf8");
    writeFileSync(join(root, "cfg.json"), '{"k":1}', "utf8");

    const expected: [string, string][] = [
      ["notes.txt", "text/plain"],
      ["doc.md", "text/markdown"],
      ["doc2.markdown", "text/markdown"],
      ["cfg.json", "application/json"],
    ];
    for (const [name, mime] of expected) {
      const res = loadAttachment(name, { projectRoot: root });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.part.media).toBe("text");
        expect(res.part.mime).toBe(mime);
        expect(res.part.name).toBe(name);
      }
    }
  });

  test("refuses invalid UTF-8, NUL bytes, PDFs and archives with reason naming the file", () => {
    const root = makeTempDir("bad-type");
    writeFileSync(join(root, "bad-utf8.txt"), Buffer.from([0x80, 0x81, 0xff]));
    writeFileSync(join(root, "has-nul.txt"), Buffer.from("abc\0def"));
    writeFileSync(join(root, "report.pdf"), Buffer.from("%PDF-1.4\n%%EOF"));
    writeFileSync(join(root, "bundle.zip"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0xff]));

    for (const file of ["bad-utf8.txt", "has-nul.txt", "report.pdf", "bundle.zip"]) {
      const res = loadAttachment(file, { projectRoot: root });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toContain(file);
    }
  });

  test("enforces 5 MB image limit and 100,000 char text limit", () => {
    const root = makeTempDir("limits");
    const okImg = Buffer.alloc(MAX_IMAGE_BYTES, 0x20);
    PNG_BYTES.copy(okImg, 0);
    writeFileSync(join(root, "ok.png"), okImg);
    expect(loadAttachment("ok.png", { projectRoot: root }).ok).toBe(true);

    const bigImg = Buffer.alloc(MAX_IMAGE_BYTES + 1, 0x20);
    PNG_BYTES.copy(bigImg, 0);
    writeFileSync(join(root, "too-big.png"), bigImg);
    const bigImgRes = loadAttachment("too-big.png", { projectRoot: root });
    expect(bigImgRes.ok).toBe(false);
    if (!bigImgRes.ok) expect(bigImgRes.reason).toContain("too-big.png");

    writeFileSync(join(root, "ok.txt"), "a".repeat(MAX_TEXT_CHARS), "utf8");
    expect(loadAttachment("ok.txt", { projectRoot: root }).ok).toBe(true);

    writeFileSync(join(root, "too-long.txt"), "a".repeat(MAX_TEXT_CHARS + 1), "utf8");
    const bigTxtRes = loadAttachment("too-long.txt", { projectRoot: root });
    expect(bigTxtRes.ok).toBe(false);
    if (!bigTxtRes.ok) expect(bigTxtRes.reason).toContain("too-long.txt");
  });
});

describe("loadAttachment path confinement and secrets", () => {
  test("refuses outside root, secret paths, directories, and allows configured allowedRoots", () => {
    const outer = makeTempDir("confinement");
    const root = join(outer, "proj");
    const extra = join(outer, "extra");
    const state = join(outer, "state");
    mkdirSync(root);
    mkdirSync(extra);
    mkdirSync(state);
    mkdirSync(join(root, "subdir"));

    writeFileSync(join(outer, "outside.txt"), "outside");
    writeFileSync(join(extra, "shared.txt"), "allowed");
    writeFileSync(join(root, ".env"), "FOO=bar");
    writeFileSync(join(root, "secrets.json"), "{}");
    writeFileSync(join(state, "data.txt"), "in state");

    expect(loadAttachment("../outside.txt", { projectRoot: root }).ok).toBe(false);
    expect(loadAttachment(join(outer, "outside.txt"), { projectRoot: root }).ok).toBe(false);
    expect(loadAttachment(join(extra, "shared.txt"), { projectRoot: root, allowedRoots: [extra] }).ok).toBe(true);
    expect(loadAttachment(".env", { projectRoot: root }).ok).toBe(false);
    expect(loadAttachment("secrets.json", { projectRoot: root }).ok).toBe(false);
    expect(loadAttachment(join(state, "data.txt"), { projectRoot: root, allowedRoots: [state], stateDir: state }).ok).toBe(false);
    expect(loadAttachment("subdir", { projectRoot: root }).ok).toBe(false);
  });

  test("refuses symlink escapes", () => {
    const outer = makeTempDir("symlink");
    const root = join(outer, "proj");
    const outsideDir = join(outer, "outside");
    mkdirSync(root);
    mkdirSync(outsideDir);
    const outsideFile = join(outsideDir, "escape.txt");
    writeFileSync(outsideFile, "escaped");

    symlinkSync(outsideDir, join(root, "link-dir"), process.platform === "win32" ? "junction" : "dir");
    expect(loadAttachment("link-dir/escape.txt", { projectRoot: root }).ok).toBe(false);

    try {
      symlinkSync(outsideFile, join(root, "link-file.txt"));
    } catch {
      return;
    }
    expect(loadAttachment("link-file.txt", { projectRoot: root }).ok).toBe(false);
  });

  test("refuses text file holding a fake secret without exposing it in reason", () => {
    const root = makeTempDir("val");
    const fakeKey = ["ghp_", "Z".repeat(24)].join("");
    writeFileSync(join(root, "config.txt"), `token = ${fakeKey}\n`, "utf8");
    const res = loadAttachment("config.txt", { projectRoot: root });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("config.txt");
      expect(res.reason).not.toContain(fakeKey);
    }
  });
});
