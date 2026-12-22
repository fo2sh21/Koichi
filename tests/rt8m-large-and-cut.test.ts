import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_MODE_CAPS } from "../src/codemode/profile.ts";
import { foldOutput } from "../src/codemode/sandbox.ts";
import { scrubSecrets } from "../src/core/event-log.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { readBounded } from "../src/tools/read_file.ts";
import { createWebFetchTool } from "../src/tools/web_fetch.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const KEY = ["github", "pat", "SYNTH1234567890abcdefghij"].join("_");
const B64 = Buffer.from(KEY, "utf8").toString("base64");
const AWS_VAL = ["aws_secret_access_key", "=", "SYNTHabc123def456ghi789jkl012mno345pqr678"].join(" ");

test("web_fetch >1MiB response scrubs encoded values before slicing", async () => {
  const bigBody = `prefix ${B64} ` + "a".repeat(1_100_000);
  const tool = createWebFetchTool({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async () => ({
      url: "https://example.com/big",
      status: 200,
      headers: { "content-type": "text/plain" },
      contentType: "text/plain",
      body: Buffer.from(bigBody, "utf8"),
      truncated: false,
    }),
  });
  const res = (await tool.run({ url: "https://example.com/big", maxChars: 2000 }, { projectRoot: tmpdir() })) as { content: string };
  expect(res.content).not.toContain(B64);
});

test("readBounded and foldOutput scrub boundary-straddling values without exceeding the length limit", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt8m-rb-")));
  dirs.push(base);
  const f = join(base, "big.txt");
  writeFileSync(f, "a".repeat(65536 - 41) + " " + AWS_VAL);
  const st = statSync(f);
  const read = readBounded(f, st.size, st.mtimeMs);
  expect(read.content.length).toBeLessThanOrEqual(65536);
  expect(String(scrubSecrets(read.content))).not.toContain("SYNTHabc123");

  const raw = "a".repeat(CODE_MODE_CAPS.outputChars - 41) + " " + AWS_VAL;
  const folded = foldOutput(raw);
  const head = folded.split("\n[output folded:")[0]!;
  expect(head.length).toBeLessThanOrEqual(CODE_MODE_CAPS.outputChars);
  expect(String(scrubSecrets(folded))).not.toContain("SYNTHabc123");

  const tight = "a".repeat(CODE_MODE_CAPS.outputChars - 6) + " " + AWS_VAL;
  const foldedTight = foldOutput(tight);
  expect(foldedTight.split("\n[output folded:")[0]!.length).toBeLessThanOrEqual(CODE_MODE_CAPS.outputChars);
  expect(foldedTight).not.toContain("aws_secret");

  // Unchanged case: benign text cut at boundary is byte-identical.
  const benign = "hello ".repeat(20_000);
  expect(foldOutput(benign)).toBe(`${benign.slice(0, CODE_MODE_CAPS.outputChars)}\n[output folded: ${benign.length - CODE_MODE_CAPS.outputChars} more characters not shown; print less]`);
});

test(">1MiB literal [REDACTED:VALUE] marker does not trigger secretSuspect flag", () => {
  const large = "[REDACTED:VALUE] " + "x".repeat(1_100_000);
  const res = scrubStringWithFlag(large);
  expect(res.out).toBe(large);
  expect(res.matchedSecretValue).toBe(false);
});
