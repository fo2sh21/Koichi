import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fitJson, readBounded } from "../src/tools/read_file.ts";
import { executeChain, RAW_OUTPUT_CAP, renderCapturedBounded, renderCapturedText } from "../src/tools/run_cmd/exec.ts";
import { bgRingOutputText } from "../src/tools/run_cmd/bg-ring.ts";
import { BG_RING_CAP, readBackground, startBackground, stopBackground } from "../src/tools/run_cmd/background.ts";

const makeAwsKey = () => ["aws_secret_access_key", " = ", "SYNTHabc123", "def456", "ghi789", "jkl012", "mno345", "pqr67"].join("");

describe("A-04/A-05: cuts scrub secrets that straddle the boundary", () => {
  test("fitJson and readBounded redact a secret across the JSON byte cap", () => {
    const secret = makeAwsKey();
    const text = "".repeat(43_681) + "\n" + secret + "\n" + "tail";
    expect(fitJson(text, 262_144).includes("SYNTHabc123")).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "rt9-fitjson-"));
    try {
      const file = join(dir, "escapes.txt");
      writeFileSync(file, text, "utf8");
      const st = statSync(file);
      const res = readBounded(file, st.size, st.mtimeMs);
      expect(res.content.includes("SYNTHabc123")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("every cut across the key is redacted for fitJson, exec cap, and background ring", () => {
    const secret = makeAwsKey();
    const full = `${"a".repeat(8)}\n${secret}\nb${"z".repeat(200)}`;
    const start = full.indexOf(secret);
    const end = start + secret.length;
    for (let cut = start + 1; cut < end; cut++) {
      const cap = Buffer.byteLength(JSON.stringify(full.slice(0, cut)), "utf8");
      const fitted = fitJson(full, cap);
      expect(fitted).not.toContain("SYNTHabc123");
      expect(fitted).not.toContain("aws_secret_access_key");
      expect(fitted.length).toBeLessThanOrEqual(cut);

      const execOut = renderCapturedBounded(Buffer.from(full, "utf8"), cut);
      expect(execOut).not.toContain("SYNTHabc123");
      expect(execOut).not.toContain("aws_secret_access_key");

      const bytes = Buffer.from(full, "utf8");
      const ringOut = bgRingOutputText({ chunks: [bytes], keptBytes: bytes.length, totalBytes: bytes.length }, bytes.length - cut);
      expect(ringOut).not.toContain("SYNTHabc123");
      expect(ringOut).not.toContain("aws_secret_access_key");
      expect(ringOut.endsWith("z".repeat(200))).toBe(true);
    }
  });

  test("fitJson without a boundary secret keeps its exact prefix and handles multibyte, surrogate boundaries", () => {
    expect(fitJson("plain text", 100)).toBe("plain text");
    expect(fitJson("x".repeat(1000), 100)).toBe("x".repeat(98));
    expect(fitJson("€".repeat(100), 50)).toBe("€".repeat(16));
    expect(fitJson("a".repeat(40) + "€".repeat(20), 47)).toBe("a".repeat(40) + "€");
  });

  test("executeChain redacts a secret across RAW_OUTPUT_CAP and keeps ordinary output byte-identical", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt9-exec-cap-"));
    try {
      const opts = { cwd: dir, env: { ...process.env } as Record<string, string>, timeoutMs: 10_000, stallMs: 10_000 };
      const secret = makeAwsKey();
      const padLen = RAW_OUTPUT_CAP - 36;
      const hit = await executeChain(
        [{ file: process.execPath, args: ["-e", `process.stdout.write("a".repeat(${padLen}) + ${JSON.stringify("\n" + secret + "\n")} + "done")`] }],
        [],
        opts,
      );
      expect(hit.truncated).toBe(true);
      expect(hit.output.includes("SYNTHabc123")).toBe(false);
      const plain = await executeChain([{ file: process.execPath, args: ["-e", 'process.stdout.write("x".repeat(2 * 1024 * 1024))'] }], [], opts);
      expect(plain.truncated).toBe(true);
      expect(plain.output).toBe("x".repeat(RAW_OUTPUT_CAP));
      const euro = "€".repeat(400_000);
      const multi = await executeChain([{ file: process.execPath, args: ["-e", `process.stdout.write("€".repeat(400000))`] }], [], opts);
      const expected = renderCapturedText(Buffer.from(euro, "utf8").subarray(0, RAW_OUTPUT_CAP).toString("utf8"));
      expect(multi.output).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("background ring does not leak a secret suffix at the trimmed front and keeps later output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt9-bg-ring-"));
    const secret = ["aws_secret_access_key", " = ", "SYNTHbg1234", "567890", "abcdef", "ghijkl", "mnopqr", "stuvwx123"].join("");
    const padAfter = BG_RING_CAP - 47;
    const script = `process.stdout.write(${JSON.stringify(secret + "\n")} + "z".repeat(${padAfter}));`;
    const ctx = { projectRoot: dir, stateDir: dir, runId: "rt9-bg-ring" };
    const started = await startBackground({ command: `bun -e ${JSON.stringify(script)}`, background: "run" }, ctx);
    try {
      let done = false;
      for (let i = 0; i < 100; i++) {
        const r = readBackground({ readHandle: started.handle, tail: 10 }, ctx);
        if (!r.alive) {
          done = true;
          expect(r.truncated).toBe(true);
          expect(r.output.includes("SYNTHbg1234")).toBe(false);
          expect(r.output.split("z").length - 1).toBe(padAfter);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(done).toBe(true);
    } finally {
      await stopBackground(started.handle, "test cleanup", ctx).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("background ring without a boundary secret keeps the exact last cap bytes, including a split multibyte char", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt9-bg-plain-"));
    const ctx = { projectRoot: dir, stateDir: dir, runId: "rt9-bg-plain" };
    const total = BG_RING_CAP + 20;
    const chars = Math.ceil(total / 3);
    const script = `process.stdout.write("€".repeat(${chars}));`;
    const started = await startBackground({ command: `bun -e ${JSON.stringify(script)}`, background: "run" }, ctx);
    try {
      let done = false;
      for (let i = 0; i < 100; i++) {
        const r = readBackground({ readHandle: started.handle }, ctx);
        if (!r.alive) {
          done = true;
          expect(r.truncated).toBe(true);
          const chars = Math.ceil(total / 3);
          const bytes = Buffer.from("€".repeat(chars), "utf8");
          const cut = bytes.length - BG_RING_CAP;
          expect(r.output).toBe(bytes.subarray(cut).toString("utf8"));
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(done).toBe(true);
    } finally {
      await stopBackground(started.handle, "test cleanup", ctx).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
