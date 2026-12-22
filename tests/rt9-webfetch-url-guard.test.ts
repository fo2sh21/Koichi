import { describe, expect, test } from "bun:test";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { createWebFetchTool } from "../src/tools/web_fetch.ts";

const pctAll = (s: string) =>
  [...Buffer.from(s, "utf8")].map((b) => "%" + b.toString(16).toUpperCase().padStart(2, "0")).join("");

function makeTool() {
  let fetched = false;
  const tool = createWebFetchTool({
    fetch: async (url) => {
      fetched = true;
      return { url, status: 200, contentType: "text/plain", body: Buffer.from("ok"), truncated: false, redirects: 0 };
    },
  });
  return { tool, wasFetched: () => fetched };
}

describe("web_fetch URL guard uses shared encoded detector", () => {
  test("refuses pct(pct(loaded value)) and pct(base64(loaded value))", async () => {
    const raw = ["SYNTH_", "WF_GUARD_", "1234567890abcdef"].join("");
    registerLoadedSecret(raw);
    for (const encoded of [pctAll(pctAll(raw)), pctAll(Buffer.from(raw, "utf8").toString("base64"))]) {
      const { tool, wasFetched } = makeTool();
      await expect(tool.run({ url: `https://example.com/?t=${encoded}` }, { projectRoot: "." })).rejects.toThrow(/secret/i);
      expect(wasFetched()).toBe(false);
    }
  });

  test("ordinary URL carrying an encoded percent sign still fetches", async () => {
    const { tool, wasFetched } = makeTool();
    const url = "https://example.com/path/a%25b?q=100%25";
    const res = (await tool.run({ url }, { projectRoot: "." })) as { content: string };
    expect(wasFetched()).toBe(true);
    expect(res.content).toContain("ok");
  });
});
