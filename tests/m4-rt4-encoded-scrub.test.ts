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

const KEY = ["sk", "ant", "a1b2c3d4e5f6g7h8i9j0"].join("-");
const REVERSED = KEY.split("").reverse().join("");
const B64 = Buffer.from(KEY, "utf8").toString("base64");

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function run(proposal: { tool: string; args: Record<string, unknown> }, file: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-m4rt4-scrub-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "f.txt"), file);
  const db = openLog(":memory:");
  const provider = scripted([{ proposals: [proposal] }, { finalAnswer: "done", stopReason: "completed" }]);
  const id = `m4rt4s-${Math.random().toString(36).slice(2, 8)}`;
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

async function expectNoReshape(file: string, decode: string) {
  const code = `const t = String(await tools.read_file({ path: "src/f.txt" }));\n${decode}\ntext("OUT:" + s.split("").reverse().join(""));`;
  const { out, seen } = await run({ tool: "run_script", args: { code } }, file);
  expect(out.status).toBe("succeeded");
  expect(seen).toContain("OUT:");
  expect(seen).not.toContain(REVERSED);
}

describe("split and misaligned base64 keys are scrubbed (#168)", () => {
  test("whitespace-split and prefixed base64 keys are redacted", () => {
    for (const text of [`### ${B64.replace(/(.{8})/g, "$1 ")}###`, `blob:\n${B64.replace(/(.{8})/g, "$1\n")}`, `x is${B64} end`]) {
      const { out, matchedSecretValue } = scrubStringWithFlag(text);
      expect(matchedSecretValue).toBe(true);
      expect(Buffer.from(out.replace(/[^A-Za-z0-9+/=]/g, ""), "base64").toString("latin1")).not.toContain(KEY);
    }
  });

  test("a script cannot rejoin a split base64 key past the scrubber", async () => {
    await expectNoReshape(`### ${B64.replace(/(.{8})/g, "$1 ")}###\n`, `const a = t.indexOf("###"); const b = t.lastIndexOf("###"); const s = atob(t.slice(a + 3, b).replace(/[^A-Za-z0-9+/=]/g, ""));`);
  });

  test("ordinary base64, hashes and prose are left alone", () => {
    const pem = Buffer.from("x".repeat(30) + " ordinary certificate body " + "y".repeat(60)).toString("base64").replace(/(.{64})/g, "$1\n");
    for (const text of [pem, "commit 3f786850e387550fdab836ed7e6dc881de23001b", "integrity sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==", "The quick brown fox jumps over the lazy dog many times today"]) {
      expect(scrubStringWithFlag(text).out).toBe(text);
    }
  });
});

describe("hex-encoded keys are scrubbed (#166)", () => {
  const HEX = Buffer.from(KEY, "utf8").toString("hex");

  test("contiguous, spaced and colon-separated hex keys are redacted", () => {
    for (const text of [`export const h = "${HEX}";`, `dump: ${HEX.replace(/(..)/g, "$1 ")}`, `mac ${HEX.replace(/(..)(?!$)/g, "$1:")}`, `id f${HEX}`]) {
      const { out, matchedSecretValue } = scrubStringWithFlag(text);
      expect(matchedSecretValue).toBe(true);
      expect(Buffer.from(out.replace(/[^0-9a-fA-F]/g, ""), "hex").toString("latin1")).not.toContain(KEY);
    }
  });

  test("a hex key read directly or decoded by a script never reaches the transcript", async () => {
    const file = `export const h = "${HEX}";\n`;
    const { out, seen } = await run({ tool: "read_file", args: { path: "src/f.txt" } }, file);
    expect(out.status).toBe("succeeded");
    expect(seen).not.toContain(HEX);
    await expectNoReshape(file, `const m = t.match(/[0-9a-fA-F]{32,}/); let s = ""; if (m) { for (let i = 0; i + 1 < m[0].length; i += 2) s += String.fromCharCode(parseInt(m[0].slice(i, i + 2), 16)); }`);
  });

  test("git hashes and sha256 digests are left alone", () => {
    for (const text of ["3f786850e387550fdab836ed7e6dc881de23001b", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "aa:bb:cc:dd:ee:ff 00:11:22:33:44:55 66:77:88:99:aa:bb"]) {
      expect(scrubStringWithFlag(text).out).toBe(text);
    }
  });
});

describe("doubly encoded keys are scrubbed (#167)", () => {
  const TWICE = Buffer.from(B64, "utf8").toString("base64");

  test("base64 of base64 and hex of base64 keys are redacted", () => {
    for (const text of [`blob ${TWICE}`, `blob ${Buffer.from(B64, "utf8").toString("hex")}`]) {
      const { out, matchedSecretValue } = scrubStringWithFlag(text);
      expect(matchedSecretValue).toBe(true);
      expect(out).not.toContain(text.slice(5));
    }
  });

  test("a script cannot double-decode a key past the scrubber", async () => {
    await expectNoReshape(`blob ${TWICE}\n`, `const m = t.match(/[A-Za-z0-9+/]{40,}={0,2}/); const s = m ? atob(atob(m[0])) : "";`);
  });

  test("a megabyte of encoded text scrubs in bounded time", () => {
    const prose = "lorem ipsum dolor sitamet consectetur adipiscing elit sed eiusmod tempor ".repeat(10000).slice(0, 740_000);
    const started = performance.now();
    for (const text of [prose, Buffer.from(prose).toString("base64")]) expect(scrubStringWithFlag(text).out).toBe(text);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
