import { expect, test } from "bun:test";
import { makeScriptCaller } from "../src/codemode/caller.ts";
import { openLog } from "../src/core/event-log.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

// #288: scripts get object results as objects (r.matches.map works), so tools.help must not tell the model to JSON.parse.
test("tools.help documents that tools.<name>() returns a plain object for object results", () => {
  const db = openLog(":memory:");
  try {
    const cg = effectiveCodeGraph(undefined, undefined);
    const registry = codeGraphRegistry(cg);
    const caller = makeScriptCaller(
      {
        db,
        runId: "rtA-rs",
        opts: { mode: "build", projectRoot: process.cwd(), codeGraph: cg, registry },
        currentEnvelope: { allowedTools: [...registry.tools.keys()] },
        consecutiveFailures: 0,
        callHistory: [],
      } as never,
      "loop-1",
      "call-1",
    );
    const help = caller.help("read_file");
    expect(help).toMatch(/returns:.*plain object/i);
    expect(help).not.toMatch(/JSON\.parse/);
  } finally {
    db.close();
  }
});
