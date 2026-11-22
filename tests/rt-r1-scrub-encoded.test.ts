import { describe, expect, test } from "bun:test";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { scrubSecrets } from "../src/core/event-log.ts";

describe("fs-4: encoded loaded secrets do not survive the scrubber", () => {
  test("base64 of a loaded secret is redacted", () => {
    const secret = "rtfs-probe-secret-value-9zqx";
    registerLoadedSecret(secret);
    const b64 = Buffer.from(secret, "utf8").toString("base64");
    const out = scrubSecrets(`token blob: ${b64}`) as string;
    expect(out).not.toContain(b64);
  });
});
