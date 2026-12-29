import { describe, expect, test } from "bun:test";
import { registerLoadedSecret, scrubStringWithFlag } from "../src/core/scrub.ts";
import { scrubSecrets } from "../src/core/event-log.ts";

// Rule: loaded-secret redaction is exact-match plus a small variant list
// (base64/base64url/unpadded/hex, min length 8/12 — scrub.ts:38). Trivial,
// mechanical transforms of the secret are NOT covered, so the secret survives
// the scrubber and is written to the log verbatim.
describe("sc-3: trivially transformed secrets bypass the scrubber", () => {
  test("URL-encoded secret is redacted", () => {
    const secret = "sc3 url secret xyz 123 !@#";
    registerLoadedSecret(secret);
    const out = scrubSecrets(`redirect=${encodeURIComponent(secret)}`) as string;
    expect(out).not.toContain(encodeURIComponent(secret));
    expect(out).not.toContain(secret);
  });

  test("uppercase-hex of a loaded secret is redacted", () => {
    const secret = "sc3-hex-secret-vwx901yz!";
    registerLoadedSecret(secret);
    const hexUpper = Buffer.from(secret, "utf8").toString("hex").toUpperCase();
    const out = scrubSecrets(`blob: ${hexUpper}`) as string;
    expect(out).not.toContain(hexUpper);
  });

  test("base64 of a short loaded secret is redacted", () => {
    const secret = "sc3-short-1";
    registerLoadedSecret(secret);
    const b64 = Buffer.from(secret, "utf8").toString("base64");
    const out = scrubSecrets(`blob: ${b64}`) as string;
    expect(out).not.toContain(b64);
  });
});

describe("short loaded secrets have hex variants", () => {
  test("hex forms of 8 to 11 character loaded secrets are redacted", () => {
    for (const secret of [["rt2", "Hex", "82"].join(""), ["rt2", "Hex", "9182"].join("")]) {
      registerLoadedSecret(secret);
      for (const hex of [Buffer.from(secret, "utf8").toString("hex"), Buffer.from(secret, "utf8").toString("hex").toUpperCase()]) {
        const { out, matchedSecretValue } = scrubStringWithFlag(`leaked ${hex} here`);
        expect(matchedSecretValue).toBe(true);
        expect(out).not.toContain(hex);
        expect(out).toContain("leaked [REDACTED:VALUE] here");
      }
    }
    expect(scrubStringWithFlag("ordinary hex-looking words stay readable").out).toBe("ordinary hex-looking words stay readable");
  });
});

describe("rt-r1-scrub-encoded", () => {
  describe("fs-4: encoded loaded secrets do not survive the scrubber", () => {
    test("base64 of a loaded secret is redacted", () => {
      const secret = "rtfs-probe-secret-value-9zqx";
      registerLoadedSecret(secret);
      const b64 = Buffer.from(secret, "utf8").toString("base64");
      const out = scrubSecrets(`token blob: ${b64}`) as string;
      expect(out).not.toContain(b64);
    });
  });
});
