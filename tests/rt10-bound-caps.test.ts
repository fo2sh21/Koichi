import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLoadedSecret, secretBoundaryLookahead } from "../src/core/scrub.ts";
import { bgRingAppend, bgRingOutputText, type BgRing } from "../src/tools/run_cmd/bg-ring.ts";
import { RAW_OUTPUT_CAP, executeChain, renderCapturedText } from "../src/tools/run_cmd/exec.ts";
import { readBounded } from "../src/tools/read_file.ts";

const dir = mkdtempSync(join(tmpdir(), "rt10-bound-caps-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("secret lookahead and lookback bounds", () => {
  test("a loaded secret longer than the old fixed lookahead is redacted across exec and read caps", async () => {
    const marker = ["SYNTH_LONG_", "LOADED_MARK_"].join("");
    const secret = marker + "M".repeat(5000);
    registerLoadedSecret(secret);
    expect(secretBoundaryLookahead()).toBeGreaterThanOrEqual(secret.length * 3);

    const pad = "a".repeat(RAW_OUTPUT_CAP - 100);
    const opts = { cwd: dir, env: { ...process.env } as Record<string, string>, timeoutMs: 10_000, stallMs: 10_000 };
    const payloadFile = join(dir, "payload.txt");
    writeFileSync(payloadFile, pad + secret + " end");
    const hit = await executeChain(
      [{ file: process.execPath, args: ["-e", "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))", payloadFile] }],
      [],
      opts,
    );
    expect(hit.output).not.toContain(marker);

    const file = join(dir, "loaded.txt");
    writeFileSync(file, pad + secret + " end");
    const st = statSync(file);
    const read = readBounded(file, st.size, st.mtimeMs, RAW_OUTPUT_CAP);
    expect(read.content).not.toContain(marker);
  });

  test("background ring redacts continued tokens and PEM bodies past the retained window", () => {
    const cap = 1024;
    const ring: BgRing = { chunks: [], keptBytes: 0, totalBytes: 0 };
    const tail = "TAILPASTLOOKBACK9999";
    const key = ["sk-", "proj-"].join("") + "A".repeat(9500) + tail;
    const full = `ok ${key} done`;
    for (let i = 0; i < full.length; i += 700) {
      bgRingAppend(ring, Buffer.from(full.slice(i, i + 700), "utf8"), cap);
    }
    const out = bgRingOutputText(ring, cap);
    expect(out).not.toContain(tail);
    expect(out).not.toContain("A".repeat(50));
    expect(out).toContain("done");

    const pemRing: BgRing = { chunks: [], keptBytes: 0, totalBytes: 0 };
    const hdr = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const ftr = ["-----END ", "RSA PRIVATE KEY-----"].join("");
    const body = Array.from({ length: 160 }, () => "B".repeat(64));
    const last = "FINALKEYLINE1234567890" + "C".repeat(42);
    const pem = `${hdr}\n${body.join("\n")}\n${last}\n${ftr}\n`;
    for (let i = 0; i < pem.length; i += 900) {
      bgRingAppend(pemRing, Buffer.from(pem.slice(i, i + 900), "utf8"), cap);
    }
    const pemOut = bgRingOutputText(pemRing, cap);
    expect(pemOut).not.toContain("FINALKEYLINE1234567890");
    expect(pemOut).not.toContain("B".repeat(64));
  });

  test("ordinary captured output remains unchanged", async () => {
    const text = "plain line\n" + "q".repeat(RAW_OUTPUT_CAP + 500);
    expect(renderCapturedText(text)).toBe(text);
    const ring: BgRing = { chunks: [], keptBytes: 0, totalBytes: 0 };
    const ascii = "x".repeat(50_000);
    bgRingAppend(ring, Buffer.from(ascii), 2048);
    expect(bgRingOutputText(ring, 2048)).toBe("x".repeat(2048));
  });
});
