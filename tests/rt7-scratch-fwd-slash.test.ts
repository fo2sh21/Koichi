import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("forward-slash homedir is redacted on Windows in scrubStringWithFlag and turn 1 scratch note", async () => {
  if (process.platform !== "win32") return;
  const fwdHome = homedir().replaceAll("\\", "/");
  expect(scrubStringWithFlag(`path=${fwdHome}/foo`).out).toBe("path=~/foo");
  expect(scrubStringWithFlag(`path=${fwdHome}/foo and ${homedir()}\\bar`).out).toBe("path=~/foo and ~\\bar");

  const base = mkdtempSync(join(tmpdir(), "rt7-c11-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const fakeScratch = join(homedir(), "koichi-nonexistent-scratch-c11").replaceAll("\\", "/");
  const db = openLog(":memory:");
  try {
    const p = createStubProvider(() => stubTurn({ text: "done" }));
    await runGraph(db, "c11", buildReActGraph({ id: "c11", prompt: "hi" }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: p,
      scratchDir: fakeScratch,
    });
    const sentScratch = (p.requests[0]!.body as { messages: { content: string }[] }).messages.find((m) =>
      m.content.includes("Scratch folder:"),
    )!.content;
    expect(sentScratch).not.toContain(fwdHome);
  } finally {
    db.close();
  }
});
