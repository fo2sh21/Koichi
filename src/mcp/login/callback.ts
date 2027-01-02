import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { registerLoadedSecret } from "../../core/scrub.ts";
import { cleanMessageText } from "./urls.ts";

export const CALLBACK_TIMEOUT_MS = 5 * 60_000;
export const MAX_IGNORED_REQUESTS = 20;
const MAX_CALLBACK_URL_BYTES = 16 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 180;

const FIXED_HTML_DONE =
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>Koichi login</title></head><body><p>You can close this window and return to Koichi.</p></body></html>";
const FIXED_HTML_ERROR =
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>Koichi login</title></head><body><p>Login did not finish. You can close this window and return to Koichi.</p></body></html>";
const FIXED_HTML_IGNORED =
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>Koichi login</title></head><body><p>This request was ignored.</p></body></html>";

const KNOWN_ERRORS: Readonly<Record<string, string>> = {
  access_denied: "Login was denied or cancelled.",
  invalid_request: "The login request was rejected.",
  unauthorized_client: "This app is not allowed to log in to that server.",
  unsupported_response_type: "The login server does not support this sign-in method.",
  invalid_scope: "The login server rejected the requested permissions.",
  server_error: "The login server had an error.",
  temporarily_unavailable: "The login server is temporarily unavailable.",
};

export interface CallbackResult {
  readonly code?: string;
  readonly iss?: string;
  readonly error?: string;
  readonly errorDescription?: string;
}

export interface CallbackServerOptions {
  readonly expectedState: string;
  readonly path?: string;
  readonly timeoutMs?: number;
  readonly maxIgnored?: number;
  readonly signal?: AbortSignal;
}

export interface CallbackServer {
  readonly redirectUrl: string;
  readonly path: string;
  wait(): Promise<CallbackResult>;
  close(): Promise<void>;
}

export function generateLoginState(): string {
  const state = randomBytes(32).toString("base64url");
  registerLoadedSecret(state);
  return state;
}

export function statesEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Converts untrusted callback error parameters into a plain, short message. */
export function formatCallbackError(error: string, description?: string): string {
  const code = cleanMessageText(error.replace(/<[^>]*>/g, " "), 64).toLowerCase();
  const base = KNOWN_ERRORS[code] ?? `Login failed (${code || "unknown error"}).`;
  if (!description) return base;
  const cleaned = cleanMessageText(description.replace(/<[^>]*>/g, " "), MAX_ERROR_MESSAGE_CHARS);
  if (cleaned.length === 0 || cleaned.toLowerCase() === code) return base;
  const combined = `${base} ${cleaned}`;
  return combined.length > MAX_ERROR_MESSAGE_CHARS + 60
    ? `${combined.slice(0, MAX_ERROR_MESSAGE_CHARS + 59)}…`
    : combined;
}

function sendFixed(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
    Connection: "close",
  });
  res.end(body);
}

export async function startCallbackServer(opts: CallbackServerOptions): Promise<CallbackServer> {
  if (opts.signal?.aborted) throw new Error("Login was cancelled.");
  const path = opts.path ?? `/callback/${randomBytes(8).toString("hex")}`;
  const timeoutMs = opts.timeoutMs ?? CALLBACK_TIMEOUT_MS;
  const maxIgnored = opts.maxIgnored ?? MAX_IGNORED_REQUESTS;

  let settled = false;
  let closing = false;
  let waitCalled = false;
  let closedReason: Error | undefined;
  let ignored = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveWait!: (value: CallbackResult) => void;
  let rejectWait!: (reason: Error) => void;
  const waitPromise = new Promise<CallbackResult>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  // Guard against unhandled rejection if the listener fails before wait() is awaited.
  waitPromise.catch(() => {});

  const server = createServer();

  const closeServer = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    opts.signal?.removeEventListener("abort", onAbort);
    if (closing) return Promise.resolve();
    closing = true;
    return new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  };

  const fail = (err: Error): void => {
    if (settled) return;
    settled = true;
    void closeServer();
    rejectWait(err);
  };

  const succeed = (result: CallbackResult): void => {
    if (settled) return;
    settled = true;
    void closeServer();
    resolveWait(result);
  };

  const onAbort = (): void => {
    fail(new Error("Login was cancelled."));
  };

  const rejectIgnored = (res: ServerResponse, status: number): void => {
    sendFixed(res, status, FIXED_HTML_IGNORED);
    ignored += 1;
    if (ignored > maxIgnored) {
      fail(new Error("Too many unexpected requests reached the local login listener."));
    }
  };

  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    if (settled) {
      sendFixed(res, 404, FIXED_HTML_IGNORED);
      return;
    }
    if (req.method !== "GET" || typeof req.url !== "string" || Buffer.byteLength(req.url, "utf8") > MAX_CALLBACK_URL_BYTES) {
      rejectIgnored(res, 404);
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(req.url, "http://127.0.0.1");
    } catch {
      rejectIgnored(res, 400);
      return;
    }
    if (parsed.pathname !== path) {
      rejectIgnored(res, 404);
      return;
    }
    const state = parsed.searchParams.get("state");
    if (state === null || !statesEqual(opts.expectedState, state)) {
      rejectIgnored(res, 400);
      return;
    }
    const code = parsed.searchParams.get("code") ?? undefined;
    if (code !== undefined) registerLoadedSecret(code);
    const iss = parsed.searchParams.get("iss") ?? undefined;
    const error = parsed.searchParams.get("error") ?? undefined;
    const errorDescription = parsed.searchParams.get("error_description") ?? undefined;
    sendFixed(res, error ? 400 : 200, error ? FIXED_HTML_ERROR : FIXED_HTML_DONE);
    succeed({
      ...(code !== undefined ? { code } : {}),
      ...(iss !== undefined ? { iss } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(errorDescription !== undefined ? { errorDescription } : {}),
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", () => reject(new Error("Could not start the local login listener.")));
    server.listen(0, "127.0.0.1", () => resolve());
  });

  if (opts.signal?.aborted) {
    await closeServer();
    throw new Error("Login was cancelled.");
  }

  const addr = server.address() as AddressInfo;
  const redirectUrl = `http://127.0.0.1:${addr.port}${path}`;

  timer = setTimeout(() => {
    fail(new Error("Login timed out before the browser returned."));
  }, timeoutMs);
  timer.unref?.();

  opts.signal?.addEventListener("abort", onAbort, { once: true });

  return {
    redirectUrl,
    path,
    wait: () => {
      waitCalled = true;
      if (closedReason) return Promise.reject(closedReason);
      return waitPromise;
    },
    close: async () => {
      if (!settled) {
        settled = true;
        closedReason = new Error("Login was cancelled.");
        if (waitCalled) rejectWait(closedReason);
      }
      await closeServer();
    },
  };
}
