import { describe, expect, test } from "bun:test";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { scrubTranscriptItem } from "../src/core/transcript.ts";

// Rule: assistant reasoning must not carry secret material into storage or
// back to the provider (compiler.ts:103-111 passes non-dropped reasoning text
// back verbatim when passBack is "required"). But scrubTranscriptItem only
// drops a reasoning block on an EXACT loaded-secret match — anything else
// (URL-encoded, split across the block, near-miss) is stored raw and passed
// back to the model on the next turn.
describe("sc-4: non-exact secrets in reasoning are stored raw and passed back", () => {
  test("URL-encoded secret in reasoning text is scrubbed or dropped", () => {
    const secret = "sc4-reason-secret-abc123!@#";
    registerLoadedSecret(secret);
    const res = scrubTranscriptItem({
      kind: "assistant",
      text: "",
      reasoning: [
        {
          field: "thinking",
          text: `let me check redirect=${encodeURIComponent(secret)} for the bug`,
        },
      ],
      toolCalls: [],
    });
    if (res.item.kind !== "assistant") throw new Error(`expected an assistant item, got ${res.item.kind}`);
    const kept = res.item.reasoning.filter((r) => !r.dropped).map((r) => r.text).join("");
    expect(kept).not.toContain(encodeURIComponent(secret));
    expect(kept).not.toContain(secret);
  });

  test("control: exact secret in reasoning is dropped", () => {
    const secret = "sc4-control-secret-def456";
    registerLoadedSecret(secret);
    const res = scrubTranscriptItem({
      kind: "assistant",
      text: "",
      reasoning: [{ field: "thinking", text: `the key is ${secret} here` }],
      toolCalls: [],
    });
    expect(res.reasoningDropped).toBe(true);
  });
});
