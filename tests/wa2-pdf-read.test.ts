import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { readProjectFile } from "../src/tools/read_file.ts";

function streamObj(num: number, content: string, compress: boolean): Buffer {
  const body = compress ? deflateSync(Buffer.from(content, "latin1")) : Buffer.from(content, "latin1");
  const head = Buffer.from(
    `${num} 0 obj\n<< /Length ${body.length}${compress ? " /Filter /FlateDecode" : ""} >>\nstream\r\n`,
    "ascii",
  );
  return Buffer.concat([head, body, Buffer.from("\r\nendstream\nendobj\n", "ascii")]);
}

function buildPdf(): Buffer {
  const page = (num: number, contentNum: number): Buffer =>
    Buffer.from(
      `${num} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentNum} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`,
      "ascii",
    );
  return Buffer.concat([
    Buffer.from("%PDF-1.4\n", "ascii"),
    Buffer.from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n", "ascii"),
    Buffer.from("2 0 obj\n<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>\nendobj\n", "ascii"),
    Buffer.from("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n", "ascii"),
    page(4, 5),
    streamObj(5, "BT /F1 12 Tf 72 720 Td (Hello page one) Tj ET", true),
    page(6, 7),
    streamObj(
      7,
      "BT /F1 12 Tf 72 720 Td [(Sec) 30 (ond page)] TJ ET 0 -20 Td (tail \\(end\\)) Tj",
      false,
    ),
  ]);
}

test("read_file extracts text per page from a small PDF", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa2-pdf-"));
  writeFileSync(join(dir, "doc.pdf"), buildPdf());
  const r = readProjectFile(dir, "doc.pdf");
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.truncated).toBe(false);
  expect(r.content).toContain("===== PAGE 1 =====");
  expect(r.content).toContain("===== PAGE 2 =====");
  expect(r.content).toContain("Hello page one");
  expect(r.content).toContain("Second page");
  expect(r.content).toContain("tail (end)");
});

test("read_file caps inflated PDF stream output", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa2-pdf-"));
  const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024, 0x20));
  const head = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${bomb.length} /Filter /FlateDecode >>\nstream\r\n`, "ascii");
  writeFileSync(join(dir, "bomb.pdf"), Buffer.concat([head, bomb, Buffer.from("\r\nendstream\nendobj\n", "ascii")]));
  const r = readProjectFile(dir, "bomb.pdf");
  expect(r.ok).toBe(true);
});

test("read_file strips control characters from PDF text", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa2-pdf-"));
  const pdf = Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Page /Contents 2 0 R >>\nendobj\n", "ascii"),
    streamObj(2, "BT (a\\000\\001b) Tj ET", false),
  ]);
  writeFileSync(join(dir, "ctl.pdf"), pdf);
  const r = readProjectFile(dir, "ctl.pdf");
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.content).toContain("ab");
});

test("read_file still reads plain text files", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa2-pdf-"));
  writeFileSync(join(dir, "note.txt"), "plain hello\n");
  const r = readProjectFile(dir, "note.txt");
  expect(r).toMatchObject({ ok: true, content: "plain hello\n", truncated: false });
});
