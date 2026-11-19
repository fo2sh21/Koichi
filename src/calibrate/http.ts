import { sseData } from "../providers/sse.ts";
import type { ProbeContext } from "./types.ts";

export interface HttpResponse {
  status: number;
  json?: unknown;
  sse?: unknown[];
  headers: Record<string, string>;
  text?: string;
  error?: string;
  timedOut?: boolean;
}

function headersToRecord(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function* bodyChunks(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function sendRaw(
  ctx: ProbeContext,
  url: string,
  init: RequestInit,
  expectStream: boolean,
): Promise<HttpResponse> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error("timeout"));
    }, Math.max(0, ctx.timeoutMs));
  });

  try {
    let res: Response;
    const fetchPromise = Promise.resolve().then(() => ctx.fetch(url, { ...init, signal: controller.signal }));
    fetchPromise.catch(() => {});
    try {
      res = await Promise.race([fetchPromise, timeoutPromise]);
    } catch (err) {
      if (timedOut || controller.signal.aborted) {
        return { status: 0, headers: {}, error: "timeout", timedOut: true };
      }
      return {
        status: 0,
        headers: {},
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const headers = headersToRecord(res.headers);
    const contentType = headers["content-type"] ?? "";

    if (expectStream && res.ok && contentType.includes("text/event-stream") && res.body) {
      const sse: unknown[] = [];
      try {
        const readStream = async (): Promise<string | undefined> => {
          for await (const data of sseData(bodyChunks(res.body!))) {
            if (data.trim() === "[DONE]") break;
            try {
              sse.push(JSON.parse(data));
            } catch {
              return "invalid_sse_json";
            }
          }
          return undefined;
        };
        const streamPromise = readStream();
        streamPromise.catch(() => {});
        const streamErr = await Promise.race([streamPromise, timeoutPromise]);
        return {
          status: res.status,
          sse,
          headers,
          ...(streamErr !== undefined ? { error: streamErr } : {}),
        };
      } catch (err) {
        if (timedOut || controller.signal.aborted) {
          return { status: 0, headers, error: "timeout", timedOut: true };
        }
        return {
          status: 0,
          headers,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    let text: string;
    const textPromise = res.text();
    textPromise.catch(() => {});
    try {
      text = await Promise.race([textPromise, timeoutPromise]);
    } catch (err) {
      if (timedOut || controller.signal.aborted) {
        return { status: 0, headers, error: "timeout", timedOut: true };
      }
      return {
        status: 0,
        headers,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (text === "") {
      return { status: res.status, headers, text };
    }

    try {
      const json: unknown = JSON.parse(text);
      return { status: res.status, json, headers, text };
    } catch {
      return { status: res.status, headers, text, error: "invalid_json" };
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function postChat(
  ctx: ProbeContext,
  body: Record<string, unknown>,
  opts: { stream: boolean },
): Promise<HttpResponse> {
  const url = `${ctx.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ctx.apiKey) headers.Authorization = `Bearer ${ctx.apiKey}`;
  return sendRaw(
    ctx,
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, stream: opts.stream }),
    },
    opts.stream,
  );
}

export function getJson(ctx: ProbeContext, path: string): Promise<HttpResponse> {
  const base = ctx.baseUrl.replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  const headers: Record<string, string> = {};
  if (ctx.apiKey) headers.Authorization = `Bearer ${ctx.apiKey}`;
  return sendRaw(ctx, `${base}${suffix}`, { method: "GET", headers }, false);
}
