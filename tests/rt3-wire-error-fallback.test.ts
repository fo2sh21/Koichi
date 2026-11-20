import { describe, expect, test } from "bun:test";
import { assembleResponse } from "../src/providers/assemble.ts";
import { anthropicMessageEvents, createAnthropicStreamParser } from "../src/providers/anthropic-wire.ts";
import { createFallbackProvider } from "../src/providers/fallback.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const OVERLOADED = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
const RATE_LIMITED = { type: "error", error: { type: "rate_limit_error", message: "Too many requests" } };

describe("wire-mapped transient provider errors must stay fallback-eligible", () => {
  test("200-envelope overloaded_error maps to server and allows fallback", () => {
    const [ev] = anthropicMessageEvents(OVERLOADED);
    expect(ev?.type).toBe("error");
    if (ev?.type !== "error") throw new Error("expected error event");
    expect(ev.kind).toBe("server");
    expect(ev.fallbackEligible).toBe(true);
  });

  test("200-envelope rate_limit_error maps to rate_limited and allows fallback", () => {
    const [ev] = anthropicMessageEvents(RATE_LIMITED);
    expect(ev?.type).toBe("error");
    if (ev?.type !== "error") throw new Error("expected error event");
    expect(ev.kind).toBe("rate_limited");
    expect(ev.fallbackEligible).toBe(true);
  });

  test("SSE error event overloaded_error allows fallback", () => {
    const [ev] = createAnthropicStreamParser()(OVERLOADED);
    expect(ev?.type).toBe("error");
    if (ev?.type !== "error") throw new Error("expected error event");
    expect(ev.kind).toBe("server");
    expect(ev.fallbackEligible).toBe(true);
  });

  test("a sick primary fails over when its error came through the wire mapper", async () => {
    const [wired] = anthropicMessageEvents(OVERLOADED);
    if (!wired || wired.type !== "error") throw new Error("expected wire error event");
    const primary = createStubProvider([[wired]], { passBack: "none" });
    const backup = createStubProvider([stubTurn({ text: "recovered", finish: "stop" })], { passBack: "none" });
    const provider = createFallbackProvider([{ provider: primary }, { provider: backup, model: "backup-model" }]);
    const resp = await assembleResponse(
      provider.send({ body: { model: "primary-model", messages: [] }, toolNames: [] }, AbortSignal.timeout(5_000)),
      { toolNames: [] },
    );
    expect(resp.fallbacks.length).toBe(1);
    expect(resp.error).toBeUndefined();
    expect(resp.text).toBe("recovered");
  });
});
