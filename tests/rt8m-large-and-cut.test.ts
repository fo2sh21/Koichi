import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_MODE_CAPS } from "../src/codemode/profile.ts";
import { foldOutput } from "../src/codemode/sandbox.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, scrubSecrets, startRun } from "../src/core/event-log.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { contextFileTool } from "../src/tools/context-file.ts";
import { readBounded } from "../src/tools/read_file.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { createWebFetchTool } from "../src/tools/web_fetch.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const KEY = ["github", "pat", "SYNTH1234567890abcdefghij"].join("_");
const B64 = Buffer.from(KEY, "utf8").toString("base64");
const PLAIN_FIELD_VAL = ["SynthNonPrefix", "FieldVal987654321"].join("");
const AWS_VAL = ["aws_secret_access_key", "=", "SYNTHabc123def456ghi789jkl012mno345pqr678"].join(" ");

test("web_fetch >1MiB response scrubs encoded values and JSON fields before slicing", async () => {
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

  const bigJson = JSON.stringify({ api_key: PLAIN_FIELD_VAL, pad: "x".repeat(1_100_000) });
  const jtool = createWebFetchTool({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async () => ({
      url: "https://example.com/big.json",
      status: 200,
      headers: { "content-type": "application/json" },
      contentType: "application/json",
      body: Buffer.from(bigJson, "utf8"),
      truncated: false,
    }),
  });
  const jres = (await jtool.run({ url: "https://example.com/big.json", maxChars: 2000 }, { projectRoot: tmpdir() })) as { content: string };
  expect(jres.content).not.toContain(PLAIN_FIELD_VAL);
});

test("context_file >1MiB JSON file scrubs JSON secret fields and preserves non-secret fields", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt8m-cf-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const bigJson = JSON.stringify({ api_key: PLAIN_FIELD_VAL, label: "keep-me", pad: "x".repeat(1_100_000) });
  writeFileSync(join(root, "big.json"), bigJson);

  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "big", projectRoot: root, stateDir });
    const page = contextFileTool.run(
      { path: "big.json", at: ck.seq, offset: 0 },
      { projectRoot: root, runId: "r", log: db, stateDir },
    ) as { content: string };
    expect(page.content).not.toContain(PLAIN_FIELD_VAL);
    expect(page.content).toContain('"label":"keep-me"');
  } finally {
    db.close();
  }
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
