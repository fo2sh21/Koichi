import { describe, expect, test } from "bun:test";
import { scrubText } from "../src/gateway/review/input.ts";

const j = (...a: string[]) => a.join("");

describe("reviewer-bound scrubbing covers env-style secret assignments", () => {
  test("PASSWORD= assignment in prose is redacted", () => {
    const secret = j("hunter2", "hunter2", "hunter2");
    const out = scrubText(`deploy with PASSWORD=${secret} tonight`);
    expect(out).not.toContain(secret);
    expect(out).toContain("PASSWORD=");
  });
  test("AWS secret access key assignment in prose is redacted", () => {
    const secret = j("wJalrXUtn", "FEMI", "Example");
    expect(scrubText(`export AWS_SECRET_ACCESS_KEY=${secret}`)).not.toContain(secret);
  });
  test("quoted and colon forms are redacted", () => {
    const secret = j("abcd", "efgh", "1234");
    expect(scrubText(`api_key: "${secret}"`)).not.toContain(secret);
    expect(scrubText(`GITHUB_TOKEN='${secret}'`)).not.toContain(secret);
  });
  test("ordinary assignments pass through", () => {
    expect(scrubText("NODE_ENV=production PORT=3000")).toBe("NODE_ENV=production PORT=3000");
  });
});
