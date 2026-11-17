import { describe, test, expect } from "bun:test";
import { containsSecretValue } from "../src/core/state-dir.ts";
import { scrubSecrets } from "../src/core/event-log.ts";
import { scan } from "../scripts/scan-clean.ts";

// Built by concatenation so this file itself passes the clean scan.
const j = (...a: string[]) => a.join("");
const XAPP = j("xapp-", "1-A0123BCDEF-1234567890-", "abcdef0123456789abcdef");
const GLPAT = j("glpat-", "AbCdEfGhIjKlMnOpQrSt");
const NPM = j("npm_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");

const scanRun = (text: string) => scan(["a.ts"], () => text);

describe("M1.1: xapp-, glpat- and npm_ tokens (lane G round 3 lead)", () => {
  for (const [name, tok] of [["xapp", XAPP], ["glpat", GLPAT], ["npm", NPM]] as const) {
    test(`${name} is caught by the runtime list, the payload scrubber and the clean scan`, () => {
      expect(containsSecretValue(`token is ${tok} ok`)).toBe(true);
      expect(scrubSecrets(`token is ${tok} ok`)).toBe("token is [REDACTED:VALUE] ok");
      expect(scanRun(`const k = "${tok}";`)[0]).toContain("secret");
    });
  }

  test("near misses stay clean", () => {
    const clean = [
      "npm_package_version npm_config_cache npm_lifecycle_event",
      j("npm_", "abc123"),
      "glpat-short",
      "xapp-config xapp-1-short",
      "myxapp-1-A0123BCDEF-1234567890-abcdef",
      "the glpat-format doc",
    ];
    for (const s of clean) {
      expect(containsSecretValue(s)).toBe(false);
      expect(scanRun(s)).toEqual([]);
    }
  });
});
