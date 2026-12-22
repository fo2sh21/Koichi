import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { codeGraphExecOpts } from "../src/tools/code-graph-registry.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function toolMessage(code: string): Promise<string> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rta9-script-err-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(base, "config.json");
  let turn = 0;
  const provider = createStubProvider(() => {
    turn++;
    if (turn === 1) return stubTurn({ text: "running script", calls: [{ name: "run_script", args: { code } }] });
    return stubTurn({ text: "done" });
  });
  const db = openLog(":memory:");
  try {
    await runGraph(db, "r-script-err", buildReActGraph({ id: "r-script-err", tier: "direct", prompt: "test" }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      alwaysAllow: true,
      ...codeGraphExecOpts(effectiveCodeGraph(undefined, undefined)),
    });
    const msgs = (provider.requests[1]!.body as { messages?: { role?: string; content?: string }[] }).messages ?? [];
    return msgs.find((m) => m.role === "tool")?.content ?? "";
  } finally {
    db.close();
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
  }
}

describe("run_script tool errors are scrubbed before sandbox", () => {
  test("caught tool error cannot reveal an assembled key", async () => {
    const key = ["sk-", "proj-", "SYNTHSCRIPT98765"].join("");
    const code = [
      "try {",
      `  await tools.read_file({ path: ${JSON.stringify(key)} });`,
      '  text("unexpected-ok");',
      "} catch (e) {",
      '  text("CAUGHT:" + String(e && e.message || e).split("").join("_"));',
      "}",
    ].join("\n");
    const msg = await toolMessage(code);
    expect(msg).toContain("CAUGHT:");
    expect(msg).not.toContain(key.split("").join("_"));
  });

  test("ordinary tool error text still reaches the script", async () => {
    const code = [
      "try {",
      '  await tools.read_file({ path: "missing-file.txt" });',
      '  text("unexpected-ok");',
      "} catch (e) {",
      '  text("CAUGHT:" + String(e && e.message || e));',
      "}",
    ].join("\n");
    const msg = await toolMessage(code);
    expect(msg).toContain("CAUGHT:");
    expect(msg).toContain("missing-file.txt");
  });
});
