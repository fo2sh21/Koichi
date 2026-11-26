import { describe, expect, test } from "bun:test";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import type { SafeFetchResult } from "../src/net/ssrf.ts";
import type { ToolContext } from "../src/tools/contracts.ts";
import { createWebFetchTool } from "../src/tools/web_fetch.ts";

const ctx: ToolContext = { projectRoot: process.cwd() };

describe("sc-2: web_fetch refuses secret-bearing URLs and scrubs result URLs", () => {
  const secret = "sc2-fetch-secret-jkl012mno";
  registerLoadedSecret(secret);

  function runFetch(seen: string[], finalUrl?: string) {
    const fetch = async (url: string): Promise<SafeFetchResult> => {
      seen.push(url);
      return {
        url: finalUrl ?? url,
        status: 200,
        contentType: "text/plain",
        body: Buffer.from("ok body", "utf8"),
        truncated: false,
        redirects: 0,
      };
    };
    return createWebFetchTool({ fetch });
  }

  test("secret in the query string is refused before any request is sent", async () => {
    const seen: string[] = [];
    const { run } = runFetch(seen);
    await expect(run({ url: `https://example.com/data?api_key=${secret}` }, ctx)).rejects.toThrow(
      /secret/i,
    );
    expect(seen.join("\n")).not.toContain(secret);
  });

  test("base64 variant of the secret in the URL is refused", async () => {
    const seen: string[] = [];
    const { run } = runFetch(seen);
    const b64 = Buffer.from(secret, "utf8").toString("base64");
    await expect(run({ url: `https://example.com/data?blob=${b64}` }, ctx)).rejects.toThrow(/secret/i);
    expect(seen.join("\n")).not.toContain(secret);
    expect(seen.join("\n")).not.toContain(b64);
  });

  test("percent-encoded secret in the URL is refused", async () => {
    const seen: string[] = [];
    const { run } = runFetch(seen);
    await expect(
      run({ url: `https://example.com/data?redirect=${encodeURIComponent(secret)}` }, ctx),
    ).rejects.toThrow(/secret/i);
    expect(seen.join("\n")).not.toContain(secret);
  });

  test("secret arriving via redirect in res.url is scrubbed from the result", async () => {
    const seen: string[] = [];
    const { run } = runFetch(seen, `https://example.com/landed?api_key=${secret}`);
    const res = (await run({ url: "https://example.com/start" }, ctx)) as { url: string; content: string };
    expect(seen).toEqual(["https://example.com/start"]);
    expect(res.url).not.toContain(secret);
    expect(res.content).not.toContain(secret);
  });
});
