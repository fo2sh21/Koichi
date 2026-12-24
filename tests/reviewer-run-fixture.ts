import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

type RunOptions = Parameters<typeof runGraph>[3];
export type Call = { name: string; args: unknown };
export type Review = string | Record<string, unknown> | Error;

export function reviewerRun() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-reviewer-run-")));
  const root = join(base, "proj");
  const outside = join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, "note.txt"), "outside-bytes");
  const db = openLog(":memory:");
  const reviews: { model: string; input: string }[] = [];
  const agentBodies: string[] = [];

  // `turns` are the agent's tool calls, one array per turn; after them the agent just stops.
  const run = (runId: string, turns: Call[][], answers: Review[], over: Partial<RunOptions> & { graph?: GraphManifestSpec; prompt?: string } = {}) => {
    let turn = 0;
    let review = 0;
    const { graph, prompt, ...options } = over;
    const provider = createStubProvider((req: CompiledRequest) => {
      const body = JSON.stringify(req.body ?? {});
      if (body.includes("You review one proposed tool call")) {
        const b = req.body as { model: string; messages: { content: string }[] };
        reviews.push({ model: b.model, input: b.messages[1]!.content });
        const answer = answers[Math.min(review++, answers.length - 1)];
        if (answer instanceof Error) throw answer;
        return stubTurn({ text: typeof answer === "string" ? answer : JSON.stringify(answer), usage: { inputTokens: 3, outputTokens: 2 } });
      }
      agentBodies.push(body);
      const calls = turns[turn++];
      if (calls === undefined) return stubTurn({ text: "finished" });
      return stubTurn({ calls: calls.map((c, i) => ({ id: `${runId}-t${turn}-${i}`, name: c.name, args: c.args })) });
    });
    return runGraph(db, runId, graph ?? buildReActGraph({ id: runId, prompt: prompt ?? "work", maxIterations: 12, declaredEffectClass: "process_spawn" }), {
      mode: "build",
      smart: true,
      projectRoot: root,
      stateDir: join(base, "state"),
      sessionId: "sess",
      provider,
      model: "stub/main",
      ...options,
    } as RunOptions);
  };
  const payloads = (runId: string, kind: string): Record<string, unknown>[] =>
    readRun(db, runId).filter((e) => e.kind === kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
  return { base, root, outside, db, run, reviews, agentBodies, payloads, note: join(outside, "note.txt"), close: () => { db.close(); rmSync(base, { recursive: true, force: true }); } };
}
