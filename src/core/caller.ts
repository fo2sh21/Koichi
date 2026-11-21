export type Caller = { kind: "model" } | { kind: "script"; callId: string };

export function callerOf(payload: unknown): Caller {
  if (payload !== null && typeof payload === "object") {
    const caller = (payload as Record<string, unknown>).caller;
    if (caller !== null && typeof caller === "object") {
      const inner = caller as Record<string, unknown>;
      if (inner.kind === "script" && typeof inner.callId === "string" && inner.callId.length > 0) {
        return { kind: "script", callId: inner.callId };
      }
    }
  }
  return { kind: "model" };
}
