import type { ScriptStep, ScriptTurn } from "./scripts.ts";

const SUMMARY_MARK = "Write a summary of the conversation so far that replaces it";

interface ChatMessage {
  role: string;
  content?: unknown;
}

export interface RequestRecord {
  chars: number;
  summary: boolean;
  flattened: boolean;
  override: boolean;
  tools: string[];
  body: string;
  summaryOut?: Promise<string>;
}

export interface FakeModelOptions {
  turns?: ScriptTurn[];
  summaryText?: string;
  upstream?: string;
  onRequest?: (rec: RequestRecord) => void;
}

export interface FakeModel {
  url: string;
  lastChars: number;
  spilled: number;
  served: Map<number, number>;
  unmatched: number;
  stop(): void;
}

export function messageText(m: ChatMessage): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (typeof p === "object" && p !== null && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("");
  return "";
}

export function locateStep(turns: ScriptTurn[], messages: ChatMessage[]): { turn: number; step: number } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const text = messageText(m);
    const turn = turns.findIndex((t) => text.includes(t.user));
    if (turn < 0) continue;
    const step = messages.slice(i + 1).filter((x) => x.role === "assistant").length;
    return { turn, step };
  }
  return null;
}

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

export function stepEvents(step: ScriptStep, idPrefix: string, promptChars: number): unknown[] {
  const out: unknown[] = [];
  if (step.text !== undefined) out.push({ choices: [{ index: 0, delta: { role: "assistant", content: step.text } }] });
  const calls = step.calls ?? [];
  calls.forEach((c, i) => {
    out.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `${idPrefix}_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] } }] });
  });
  out.push({ choices: [{ index: 0, delta: {}, finish_reason: calls.length > 0 ? "tool_calls" : "stop" }] });
  out.push({ choices: [], usage: { prompt_tokens: Math.ceil(promptChars / 4), completion_tokens: 50 } });
  return out;
}

export async function sseText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const raw = await new Response(stream).text();
  let text = "";
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    try {
      const delta = (JSON.parse(line.slice(6)) as { choices?: { delta?: { content?: unknown } }[] }).choices?.[0]?.delta?.content;
      if (typeof delta === "string") text += delta;
    } catch {}
  }
  return text;
}

export function startFakeModel(opts: FakeModelOptions): FakeModel {
  const served = new Map<number, number>();
  const state = { unmatched: 0, lastChars: 0, spilled: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const raw = await req.text();
      if (!url.pathname.endsWith("/chat/completions")) return passThrough(req, url, raw);
      const body = JSON.parse(raw) as { messages?: ChatMessage[]; tools?: { function?: { name?: string } }[] };
      const messages = body.messages ?? [];
      const last = messages.at(-1);
      const summary = last !== undefined && messageText(last).includes(SUMMARY_MARK);
      const rec: RequestRecord = {
        chars: raw.length,
        summary,
        flattened: summary && messageText(messages[0] ?? { role: "" }).includes("You summarize the log"),
        override: summary && opts.summaryText !== undefined,
        tools: (body.tools ?? []).map((t) => t.function?.name ?? ""),
        body: raw,
      };
      opts.onRequest?.(rec);
      state.lastChars = raw.length;
      if (raw.includes("[output spilled:")) state.spilled++;
      if (rec.override) return sse(stepEvents({ text: opts.summaryText! }, "summary", raw.length));
      if (rec.summary && opts.turns) {
        state.unmatched++;
        return new Response("summary requested while seeding", { status: 500 });
      }
      if (opts.turns) {
        const at = locateStep(opts.turns, messages);
        const step = at ? opts.turns[at.turn]!.steps[at.step] : undefined;
        if (at && step) {
          served.set(at.turn, Math.max(served.get(at.turn) ?? -1, at.step));
          return sse(stepEvents(step, `call_t${at.turn}_s${at.step}`, raw.length));
        }
        state.unmatched++;
        return sse(stepEvents({ text: "Done." }, "unmatched", raw.length));
      }
      const res = await passThrough(req, url, raw);
      if (!summary || !res.body) return res;
      const [mine, theirs] = res.body.tee();
      rec.summaryOut = sseText(mine);
      return new Response(theirs, { status: res.status, headers: res.headers });
    },
  });

  async function passThrough(req: Request, url: URL, raw: string): Promise<Response> {
    if (opts.upstream === undefined) return new Response("no upstream", { status: 502 });
    const target = opts.upstream.replace(/\/$/, "") + url.pathname + url.search;
    const headers = new Headers(req.headers);
    headers.delete("host");
    headers.delete("content-length");
    headers.set("accept-encoding", "identity");
    const up = await fetch(target, { method: req.method, headers, body: req.method === "GET" ? undefined : raw });
    const out = new Headers(up.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    return new Response(up.body, { status: up.status, headers: out });
  }

  return {
    url: `http://127.0.0.1:${server.port}`,
    served,
    get unmatched() {
      return state.unmatched;
    },
    get lastChars() {
      return state.lastChars;
    },
    get spilled() {
      return state.spilled;
    },
    stop: () => server.stop(true),
  };
}
