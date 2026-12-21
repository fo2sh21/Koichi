import { expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { contextExpandTool } from "../src/tools/context.ts";
import { historyExpandTool, historyFindTool } from "../src/tools/history.ts";
import { renderCard } from "../src/context/fold/render.ts";
import { buildFoldCard } from "../src/context/fold/index-build.ts";

test("history_expand, FTS snippets, and fold cards scrub late-registered values and terminal escapes", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ansi = "\x1b[31mRED\x1b[0m";
    const value = "SYNTH_LATE_VAL_LANE_C_9f8e7d6c5b4a";
    const prop = appendEvent(db, "r", "tool.proposed", { tool: "run_cmd", args: { command: `echo ${value}` } }, { actor: "model" });
    const resEv = appendEvent(
      db,
      "r",
      "tool.result",
      { tool: "run_cmd", proposalId: prop.id, ok: true, output: { exitCode: 0, stdout: `hello ${ansi} ${value} world` } },
      { actor: "kernel" },
    );

    const ctx = { projectRoot: ".", runId: "r", log: db };

    // Populate the in-memory FTS index before the value is registered.
    historyFindTool.run({ text: "hello" }, ctx);

    registerLoadedSecret(value);

    const expanded = historyExpandTool.run({ seq: resEv.seq }, ctx) as { content: string };
    const ctxExpanded = contextExpandTool.run({ handle: `o${resEv.seq}` }, ctx) as { content: string };
    const found = historyFindTool.run({ text: "hello" }, ctx) as { matches: string[]; outputs?: string[] };
    const foundCmds = historyFindTool.run({ kind: "cmd" }, ctx) as { matches: string[] };
    const card = renderCard(buildFoldCard([prop, resEv]), "f1");

    expect(ctxExpanded.content).not.toContain(value);
    expect(ctxExpanded.content).not.toContain("\x1b[");

    expect({
      historyExpandHasValue: expanded.content.includes(value),
      historyExpandHasAnsi: expanded.content.includes("\\u001b[") || expanded.content.includes("\x1b["),
      ftsOutputHasValue: (found.outputs ?? []).some((s) => s.includes(value)),
      historyMatchHasValue: foundCmds.matches.some((m) => m.includes(value)),
      foldCardHasValue: card.includes(value),
    }).toEqual({
      historyExpandHasValue: false,
      historyExpandHasAnsi: false,
      ftsOutputHasValue: false,
      historyMatchHasValue: false,
      foldCardHasValue: false,
    });
  } finally {
    db.close();
  }
});
