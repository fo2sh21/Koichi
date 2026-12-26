import { escapeTagMarkers } from "../context/markers.ts";

export type AskModel = (input: {
  system: string;
  user: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
}) => Promise<{ text: string; model: string }>;

export interface ModelCallOptions {
  now?: () => Date;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export const MAX_OUTPUT_TOKENS = 24_000;
export const DEFAULT_TIMEOUT_MS = 60_000;

export function escapeFileTag(text: string): string {
  return escapeTagMarkers(text, "file");
}

export function parseObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

export async function askWithin(
  ask: AskModel,
  system: string,
  user: string,
  maxOutputTokens: number,
  opts: ModelCallOptions,
): Promise<{ text: string; model: string } | null> {
  if (opts.signal?.aborted) return null;
  const ctrl = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      ctrl.abort();
      resolve(null);
    }, timeoutMs);
    if (opts.signal) {
      onAbort = () => {
        ctrl.abort();
        resolve(null);
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    const result = await Promise.race([
      Promise.resolve().then(() =>
        ask({ system, user, maxOutputTokens, signal: ctrl.signal }),
      ),
      stopped,
    ]);
    if (!result || typeof result.text !== "string") return null;
    return { text: result.text, model: typeof result.model === "string" ? result.model : "" };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
  }
}
