import { describe, expect, test } from "bun:test";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { scrubSecrets } from "../src/core/event-log.ts";
import { scrubTranscriptItem } from "../src/core/transcript.ts";

// Rule: logged payload text must contain no secret value (doc 37 proof §§16-25:
// scrubSecrets redaction runs before every write). Object KEYS are never
// scrubbed (scrub.ts walkJsonValue only redacts secret-suffixed key VALUES;
// event-log.ts only replaces secret-named VALUES), so a secret embedded in a
// JSON key survives into the log, FTS index, and exports.
describe("sc-1: secret text inside JSON object keys is never redacted", () => {
  test("object payload key containing the loaded secret is redacted", () => {
    const secret = "sc1-jsonkey-secret-abc123xyz";
    registerLoadedSecret(secret);
    const payload = { config: { [`token_${secret}`]: "value", other: "x" } };
    const out = JSON.stringify(scrubSecrets(payload));
    expect(out).not.toContain(secret);
  });

  test("JSON string with the secret in a key is redacted", () => {
    const secret = "sc1-jsonstr-secret-def456uvw";
    registerLoadedSecret(secret);
    const raw = `{"session_${secret}": "ok", "n": 1}`;
    const out = scrubSecrets(raw) as string;
    expect(out).not.toContain(secret);
  });

  test("tool_result transcript content with the secret in a key is redacted", () => {
    const secret = "sc1-toolres-secret-ghi789rst";
    registerLoadedSecret(secret);
    const res = scrubTranscriptItem({
      kind: "tool_result",
      toolCallId: "c1",
      ok: true,
      content: `{"api_key_${secret}": "1"}`,
    });
    expect(res.item.kind === "tool_result" ? res.item.content : "").not.toContain(secret);
  });
});
