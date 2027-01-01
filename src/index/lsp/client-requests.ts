import { assertAllowedMethod, type AllowedLspMethod } from "./protocol.ts";

export interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class CancelError extends Error {
  readonly kind: "timeout" | "aborted";

  constructor(kind: "timeout" | "aborted") {
    super(kind);
    this.kind = kind;
  }
}

export class RequestTracker {
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 0;

  sendRequest(
    write: (payload: Record<string, unknown>) => void,
    method: AllowedLspMethod,
    params: unknown,
  ): Promise<unknown> {
    assertAllowedMethod(method);
    const id = ++this.nextId;
    return new Promise<unknown>((resolveReq, rejectReq) => {
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq });
      try {
        write({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  requestWithTimeout(
    write: (payload: Record<string, unknown>) => void,
    cancelRequest: (id: number) => void,
    method: AllowedLspMethod,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    assertAllowedMethod(method);
    if (signal?.aborted) return Promise.reject(new CancelError("aborted"));
    const id = ++this.nextId;
    return new Promise<unknown>((resolveReq, rejectReq) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const cancel = (kind: "timeout" | "aborted"): void =>
        done(() => {
          this.pending.delete(id);
          try {
            cancelRequest(id);
          } catch {}
          rejectReq(new CancelError(kind));
        });
      const onAbort = (): void => cancel("aborted");
      const timer = setTimeout(() => cancel("timeout"), Math.max(0, Math.floor(timeoutMs)));
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (val) => done(() => resolveReq(val)),
        reject: (err) => done(() => rejectReq(err)),
      });
      try {
        write({ id, method, params });
      } catch (err) {
        done(() => {
          this.pending.delete(id);
          rejectReq(err instanceof Error ? err : new Error(String(err)));
        });
      }
    });
  }

  handleReply(
    id: number,
    error: { code?: number; message?: string } | undefined,
    result: unknown,
    onAnswered?: () => void,
  ): void {
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    if (error) waiter.reject(new Error(error.message ?? "LSP error"));
    else {
      onAnswered?.();
      waiter.resolve(result);
    }
  }

  failAll(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}
