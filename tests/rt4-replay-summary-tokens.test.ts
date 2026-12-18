// Data-driven: turnMetrics (evals/context/replay.ts) must include summary calls (model.response with purpose)
// in tokensIn and modelCalls, and expose separate summaryCalls / summaryTokensIn fields.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { turnMetrics } from "../evals/context/replay.ts";
import { render } from "../evals/context/report/render.ts";
import { fromReplay, normalize } from "../evals/context/report/rows.ts";

const DATA = "D:/local-model-agent/dev/redteam/m6-r4/data";
const rows = readFileSync(`${DATA}/block3-beam.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l));

for (const tag of ["dfed749d11552434-t1-fold-0", "dfed749d11552434-t1-gist-0"]) {
  test(`${tag}: tokensIn and modelCalls cover every model request, summary calls included`, () => {
    const r = rows.find((x) => x.tag === tag)!;
    const stateDir = `${DATA}/runs/${tag}`;
    const forkSessionId = (r.runId as string).replace(/-t\d+$/, "");
    const m = turnMetrics(stateDir, forkSessionId);
    const db = new Database(`${stateDir}/harness.db`, { readonly: true });
    const reqs = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'model.request'").all(r.runId) as { payload: string }[];
    const resps = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'model.response'").all(r.runId) as { payload: string }[];
    const input = resps.reduce((s, x) => s + ((JSON.parse(x.payload).usage?.inputTokens as number) ?? 0), 0);
    const summaryResps = resps.filter((x) => JSON.parse(x.payload).purpose === "summary");
    const summaryInput = summaryResps.reduce((s, x) => s + ((JSON.parse(x.payload).usage?.inputTokens as number) ?? 0), 0);
    db.close();
    console.log(`${tag}: computed tokensIn=${m.tokensIn} modelCalls=${m.modelCalls} summaryCalls=${m.summaryCalls} summaryTokensIn=${m.summaryTokensIn}; log: input=${input}, requests=${reqs.length} (summary=${summaryResps.length})`);
    expect({ tokensIn: m.tokensIn, modelCalls: m.modelCalls, summaryCalls: m.summaryCalls, summaryTokensIn: m.summaryTokensIn }).toEqual({
      tokensIn: input,
      modelCalls: reqs.length,
      summaryCalls: summaryResps.length,
      summaryTokensIn: summaryInput,
    });
    const row = fromReplay({ tag, turnRunId: r.runId, arm: r.arm, rep: r.rep, success: true, ...m });
    expect(row).toMatchObject({ tokensIn: input, modelCalls: reqs.length, summaryCalls: summaryResps.length, summaryTokensIn: summaryInput });
    const report = render(normalize([{ tag, turnRunId: r.runId, arm: r.arm, rep: r.rep, checkpointSeq: r.checkpointSeq, success: true, ...m }]));
    expect(report).toContain("summary calls");
    expect(report).toContain("summary tokens in");
  });
}
