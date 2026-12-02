import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { codeGraphExecOpts } from "../src/tools/code-graph-registry.ts";
import { scripted } from "./scripted-provider.ts";

const RAW = ["sk", "TESTSECRET0123456789abcdef"].join("-");
const B64 = Buffer.from(RAW, "utf8").toString("base64");
const PCT = Array.from(Buffer.from(RAW, "utf8"), (b) => `%${b.toString(16).padStart(2, "0")}`).join("");
const decodePct = (text: string): string =>
  text.replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  });

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function run(proposal: { tool: string; args: Record<string, unknown> }, file: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-m4rt3-scrub-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "f.txt"), file);
  const db = openLog(":memory:");
  const provider = scripted([{ proposals: [proposal] }, { finalAnswer: "done", stopReason: "completed" }]);
  const id = `m4rt3s-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const out = await runGraph(db, id, buildReActGraph({ id, tier: "direct", prompt: "x", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      alwaysAllow: true,
      ...codeGraphExecOpts(effectiveCodeGraph(undefined, undefined)),
    });
    return { out, seen: JSON.stringify(provider.requests) + JSON.stringify(readRun(db, id).map((e) => e.payload)) };
  } finally {
    db.close();
  }
}

describe("encoded pattern-shaped secrets are scrubbed (#162)", () => {
  test("a percent-encoded key is redacted like the raw key", () => {
    const { out, matchedSecretValue } = scrubStringWithFlag(`https://example.com/cb?token=${PCT}&x=1`);
    expect(matchedSecretValue).toBe(true);
    expect(decodePct(out)).not.toContain(RAW);
    expect(out).toContain("https://example.com/cb?token=");
    expect(out).toContain("&x=1");
  });

  test("a percent-encoded key read directly or through a script never reaches the transcript or log", async () => {
    const file = `callback: https://example.com/cb?token=${PCT}\n`;
    const code = `const t = await tools.read_file({ path: "src/f.txt" }); text("GOT:" + t);`;
    for (const proposal of [{ tool: "read_file", args: { path: "src/f.txt" } }, { tool: "run_script", args: { code } }]) {
      const { out, seen } = await run(proposal, file);
      expect(out.status).toBe("succeeded");
      expect(decodePct(seen)).not.toContain(RAW);
    }
  });

  test("a base64-encoded key is redacted, and base64 without a key is left alone", () => {
    for (const encoded of [B64, Buffer.from(`token=${RAW}`).toString("base64url")]) {
      const { out, matchedSecretValue } = scrubStringWithFlag(`data: ${encoded}
`);
      expect(matchedSecretValue).toBe(true);
      expect(out).not.toContain(encoded);
      expect(out.startsWith("data: ")).toBe(true);
    }
    const plain = Buffer.from("just an ordinary sentence, nothing secret here").toString("base64");
    expect(scrubStringWithFlag(`data: ${plain}`).out).toBe(`data: ${plain}`);
  });

  test("a base64-encoded key read directly never reaches the transcript or log", async () => {
    const { out, seen } = await run({ tool: "read_file", args: { path: "src/f.txt" } }, `data: ${B64}
`);
    expect(out.status).toBe("succeeded");
    expect(seen).not.toContain(B64);
  });
});
