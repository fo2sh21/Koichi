import { expect, test } from "bun:test";
import { makeScriptCaller } from "../src/codemode/caller.ts";
import { openLog } from "../src/core/event-log.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

// dfed749d11552434-t1-fold-1 (4359), be6eab3da82062d5-t1-fold-0 (6919, 7133), da1b674aa9817b99-t1-fold-1 (5510, 5532):
// caller.ts:58 returns JSON.stringify(output) for object-returning tools (read_file, search_corpus),
// so tools.help must tell the model it receives a JSON string instead of an object.
test("tools.help documents that tools.<name>() returns a JSON string for object results", () => {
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
    expect(caller.help("read_file")).toMatch(/returns.*JSON|JSON\.parse/i);
  } finally {
    db.close();
  }
});
