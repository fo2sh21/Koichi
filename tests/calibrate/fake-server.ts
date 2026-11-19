export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  rawBody: string | undefined;
  body: unknown;
  signal?: AbortSignal;
}

export type FakeHandler =
  | ((url: string, body: unknown, req: RecordedRequest) => Response | Promise<Response> | undefined)
  | {
      match: (url: string, body: unknown, req: RecordedRequest) => boolean;
      respond: (req: RecordedRequest) => Response | Promise<Response>;
    };

export interface FakeServer {
  fetch: typeof fetch;
  requests: RecordedRequest[];
}

function normalizeHeaders(input: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [k, v] of input) {
      out[k.toLowerCase()] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined) out[k.toLowerCase()] = v;
  }
  return out;
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function textResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain", ...headers },
  });
}

export function sseResponse(chunks: unknown[], status = 200, headers: Record<string, string> = {}, split = 11): Response {
  const payload = chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join("");
  const bytes = new TextEncoder().encode(payload);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += split) {
    parts.push(bytes.slice(i, i + split));
  }
  return new Response(
    new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (const p of parts) ctrl.enqueue(p);
        ctrl.close();
      },
    }),
    {
      status,
      headers: { "content-type": "text/event-stream", ...headers },
    },
  );
}

export function createFakeServer(handlers: readonly FakeHandler[]): FakeServer {
  const requests: RecordedRequest[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = normalizeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    let body: unknown;
    if (rawBody !== undefined) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = undefined;
      }
    }
    const signal = init?.signal ?? undefined;
    const req: RecordedRequest = { url, method, headers, rawBody, body, ...(signal ? { signal } : {}) };
    requests.push(req);

    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const runHandlers = async (): Promise<Response> => {
      for (const h of handlers) {
        if (typeof h === "function") {
          const res = await h(url, body, req);
          if (res !== undefined) return res;
        } else if (h.match(url, body, req)) {
          return await h.respond(req);
        }
      }
      return jsonResponse({ error: "unmatched fake route", url }, 404);
    };

    if (!signal) return runHandlers();

    return await new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
      runHandlers().then(
        (res) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }) as typeof fetch;

  return { fetch: fetchImpl, requests };
}
