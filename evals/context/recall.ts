import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadOperatorConfig } from "../../src/config/trust.ts";
import { assembleResponse } from "../../src/providers/assemble.ts";
import type { DialectProfile } from "../../src/providers/profiles.ts";
import type { Provider } from "../../src/providers/types.ts";
import { liveModel } from "../../src/runtime/live-model.ts";
import { checkTask, loadHistory, runExpand, runFind, type RecallTask, type RunHistory } from "./recall-context.ts";

const CAP = 8_000;
const MAX_TURNS = 6;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "history_find",
      description: "Search this run's history index. Returns matching index lines (#seq kind ...). All filters are optional and combine with AND.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["read", "edit", "cmd", "error", "verifier", "approval", "todo"] },
          path: { type: "string", description: "file path suffix, for read and edit entries" },
          text: { type: "string", description: "substring of the command, error, path or todo text" },
          seqFrom: { type: "integer" },
          seqTo: { type: "integer" },
          limit: { type: "integer", description: "max lines, default 20, newest kept" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "history_expand",
      description: `Return the logged payload of one history event by its seq, ${CAP} characters at a time. The reply says the total length; pass offset to read further, or grep to get only the windows around a case-insensitive substring.`,
      parameters: {
        type: "object",
        properties: {
          seq: { type: "integer" },
          offset: { type: "integer", description: "start character, default 0" },
          grep: { type: "string", description: "return only windows around each match" },
        },
        required: ["seq"],
      },
    },
  },
] as const;

const SYSTEM = [
  "You are answering a question about an earlier coding session you ran. The session's tool outputs are no longer in context.",
  "You have an index of what happened (fold cards: one line per file read, edit, command, error, todo update), plus the session's own summary.",
  "Answer from evidence. Quote exact text when asked. Keep the final answer short.",
].join("\n");

interface Outcome {
  id: string;
  arm: string;
  correct: boolean;
  answer: string;
  turns: number;
  finds: number;
  zeroFinds: number;
  expands: number;
  wrongExpands: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
}

type Msg = Record<string, unknown>;

async function ask(provider: Provider, profile: DialectProfile, model: string | undefined, task: RecallTask, h: RunHistory, arm: string, goldSeqs: Set<number>): Promise<Outcome> {
  const withTools = arm === "tools";
  const session = randomUUID().replaceAll("-", "");
  const user = [`<summary>\n${h.summary}\n</summary>`, `<fold-cards>\n${h.cards}\n</fold-cards>`, `Question: ${task.question}`].join("\n\n");
  const messages: Msg[] = [{ role: "system", content: SYSTEM }, { role: "user", content: user }];
  const out: Outcome = { id: task.id, arm, correct: false, answer: "", turns: 0, finds: 0, zeroFinds: 0, expands: 0, wrongExpands: 0, inputTokens: 0, outputTokens: 0 };
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const body: Msg = { ...(model ? { model } : {}), messages };
    if (withTools) body.tools = TOOLS;
    if (profile.effort) body.reasoning_effort = profile.effort;
    if (profile.streaming) {
      body.stream = true;
      if (profile.includeUsage) body.stream_options = { include_usage: true };
    }
    const names = withTools ? TOOLS.map((t) => t.function.name) : [];
    const headers = profile.sessionHeader ? { [profile.sessionHeader]: session } : undefined;
    const res = await assembleResponse(provider.send({ body, toolNames: names, ...(headers ? { headers } : {}) }, AbortSignal.timeout(300_000)), { toolNames: names });
    out.turns++;
    out.inputTokens += res.usage?.inputTokens ?? 0;
    out.outputTokens += res.usage?.outputTokens ?? 0;
    if (res.error) {
      out.error = `${res.error.kind}: ${res.error.message}`.slice(0, 300);
      return out;
    }
    if (res.toolCalls.length === 0) {
      out.answer = res.text.trim();
      out.correct = task.mustMatch.every((m) => new RegExp(m, "i").test(out.answer));
      return out;
    }
    const msg: Msg = {
      role: "assistant",
      content: res.text,
      tool_calls: res.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
    };
    if (profile.passBack === "required") {
      for (const field of ["reasoning_content", "reasoning"] as const) {
        const blocks = res.reasoning.filter((r) => r.field === field);
        if (blocks.length > 0) msg[field] = blocks.map((r) => r.text).join("");
      }
    }
    messages.push(msg);
    for (const c of res.toolCalls) {
      const a = (c.args ?? {}) as Record<string, unknown>;
      let content: string;
      if (c.name === "history_find") {
        out.finds++;
        content = runFind(h, a);
        if (content === "no matches") out.zeroFinds++;
      } else if (c.name === "history_expand") {
        out.expands++;
        const seq = Number(a["seq"]);
        if (!goldSeqs.has(seq)) out.wrongExpands++;
        content = runExpand(h, seq, CAP, a);
      } else content = `unknown tool ${c.name}`;
      messages.push({ role: "tool", tool_call_id: c.id, content });
    }
  }
  out.error = "turn cap";
  return out;
}

function resolveProvider(spec: string): { provider: Provider; profile: DialectProfile; model?: string } {
  const userPath = process.env["KOICHI_USER_CONFIG"] ?? join(homedir(), ".koichi", "config.json");
  const loaded = loadOperatorConfig({ stateDir: join(homedir(), ".koichi", "state"), projectRoot: process.cwd(), userPath });
  const m = liveModel(loaded.config.providers, [], {}, spec);
  if (!m.provider || !m.profile) throw new Error(`no provider for ${spec}`);
  return { provider: m.provider, profile: m.profile, ...(m.model ? { model: m.model } : {}) };
}

if (import.meta.main) {
  const [dbPath, tasksPath, mode = "check", spec = "opencode-go/muse-spark-1.3-contributor", outPath] = process.argv.slice(2);
  if (!dbPath || !tasksPath) throw new Error("usage: recall.ts <db copy> <tasks.json> [check|tools|none] [provider/model] [out.jsonl]");
  const db = new Database(dbPath, { readonly: true });
  const tasks = JSON.parse(readFileSync(tasksPath, "utf8")) as RecallTask[];
  const histories = new Map<string, RunHistory>();
  const hist = (runId: string): RunHistory => {
    let h = histories.get(runId);
    if (!h) histories.set(runId, (h = loadHistory(db, runId)));
    return h;
  };
  if (mode === "check") {
    for (const t of tasks) console.log(JSON.stringify(checkTask(t, hist(t.runId), CAP)));
  } else {
    const { provider, profile, model } = resolveProvider(spec);
    for (const t of tasks) {
      const h = hist(t.runId);
      const c = checkTask(t, h, CAP);
      const o = await ask(provider, profile, model, t, h, mode, new Set(c.goldSeqs));
      const line = JSON.stringify(o);
      console.log(line);
      if (outPath) appendFileSync(outPath, `${line}\n`);
    }
  }
}
