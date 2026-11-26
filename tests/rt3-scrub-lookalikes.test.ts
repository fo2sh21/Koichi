import { describe, expect, test } from "bun:test";
import { scrubSecrets } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { scrubTranscriptItem } from "../src/core/transcript.ts";
import type { SafeFetchResult } from "../src/net/ssrf.ts";
import type { ToolContext } from "../src/tools/contracts.ts";
import { createWebFetchTool } from "../src/tools/web_fetch.ts";

const ctx: ToolContext = { projectRoot: process.cwd() };

describe("rt3 look-alikes and normal behaviour stay intact", () => {
  test("ordinary JSON keys and values pass through byte-identical", () => {
    const raw = '{"tokens":12,"name":"alice","items":[1,true,null]}';
    expect(scrubSecrets(raw)).toBe(raw);
    expect(scrubSecrets({ tokens: 100, text: "hello world" })).toEqual({ tokens: 100, text: "hello world" });
  });

  test("task-shaped look-alikes are not secrets", () => {
    expect(scrubSecrets("task-12345678")).toBe("task-12345678");
    expect(scrubSecrets("see risk-20261117 and desk-00000042")).toBe("see risk-20261117 and desk-00000042");
  });

  test("uppercase exact secret is still not a match; lowercase hex variant is", () => {
    const secret = "rt3-look-secret-abc123xyz";
    registerLoadedSecret(secret);
    expect(scrubSecrets(`case ${secret.toUpperCase()}`)).toBe(`case ${secret.toUpperCase()}`);
    const hexLower = Buffer.from(secret, "utf8").toString("hex");
    expect(scrubSecrets(`blob: ${hexLower}`) as string).not.toContain(hexLower);
  });

  test("percent-encoded text without a registered secret is untouched", () => {
    expect(scrubSecrets("go to a%20b now")).toBe("go to a%20b now");
  });

  test("colliding scrubbed keys are both kept via suffixing", () => {
    const secret = "rt3 collide k 7890abcd";
    registerLoadedSecret(secret);
    const out = JSON.stringify(scrubSecrets({ [secret]: 1, [encodeURIComponent(secret)]: 2 }));
    expect(out).not.toContain(secret);
    expect(out).toContain('"[REDACTED:VALUE]":1');
    expect(out).toContain('"[REDACTED:VALUE]__2":2');
  });

  test("reasoning without a secret is kept verbatim", () => {
    const res = scrubTranscriptItem({
      kind: "assistant",
      text: "hi",
      reasoning: [{ field: "thinking", text: "let me check the docs for the bug" }],
      toolCalls: [],
    });
    expect(res.reasoningDropped).toBe(false);
    expect(res.secretFound).toBe(false);
    if (res.item.kind === "assistant") {
      expect(res.item.reasoning.map((r) => r.text).join("")).toContain("docs");
    } else {
      throw new Error("expected assistant item");
    }
  });

  test("web_fetch with a clean URL fetches and echoes the URL intact", async () => {
    const seen: string[] = [];
    const tool = createWebFetchTool({
      fetch: async (url: string): Promise<SafeFetchResult> => {
        seen.push(url);
        return {
          url,
          status: 200,
          contentType: "text/plain",
          body: Buffer.from("plain body", "utf8"),
          truncated: false,
          redirects: 0,
        };
      },
    });
    const res = (await tool.run({ url: "https://example.com/docs" }, ctx)) as {
      url: string;
      content: string;
    };
    expect(seen).toEqual(["https://example.com/docs"]);
    expect(res.url).toBe("https://example.com/docs");
    expect(res.content).toContain("plain body");
  });

  test("oversized text skips decoding but still exact-redacts", () => {
    const secret = "rt3-oversize-secret-4567wxyz";
    registerLoadedSecret(secret);
    const big = `${secret} ${"a%20".repeat(400_000)}`;
    const out = scrubSecrets(big) as string;
    expect(out).not.toContain(secret);
    expect(out).toContain("[REDACTED:VALUE]");
  });

  test("large text with an encoded secret redacts in one pass", () => {
    const secret = "rt3-large-encoded-secret 99!";
    registerLoadedSecret(secret);
    const big = `${"pad ".repeat(50_000)}${encodeURIComponent(secret)} tail`;
    const out = scrubSecrets(big) as string;
    expect(out).not.toContain(secret);
    expect(out).not.toContain(encodeURIComponent(secret));
    expect(out).toContain("[REDACTED:VALUE]");
  });
});
