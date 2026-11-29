import { describe, expect, test } from "bun:test";
import { assertHttpsOrLoopback } from "../src/config/update-url.ts";

describe("pin: scheme and hostname allowlist", () => {
  const allowed = [
    "https://example.com/manifest.json",
    "HTTPS://example.com/manifest.json",
    "https://user:pass@example.com/manifest.json",
    "http://localhost/manifest.json",
    "http://LOCALHOST/manifest.json",
    "http://127.0.0.1/manifest.json",
    "http://127.1/manifest.json",
    "http://0x7f000001/manifest.json",
    "http://2130706433/manifest.json",
    "http://[::1]/manifest.json",
    "http://[0:0:0:0:0:0:0:1]/manifest.json",
  ];
  for (const url of allowed) {
    test(`allows ${url}`, () => {
      expect(() => assertHttpsOrLoopback(url)).not.toThrow();
    });
  }
  const refused = [
    "http://evil.example/manifest.json",
    "http://localhost.evil.example/manifest.json",
    "http://localhost./manifest.json",
    "http://127.0.0.1.nip.io/manifest.json",
    "http://127.0.0.2/manifest.json",
    "http://0.0.0.0/manifest.json",
    "http://[::ffff:127.0.0.1]/manifest.json",
    "http://localhost@evil.example/manifest.json",
    "http://evil.example#@localhost/manifest.json",
    "http://evil.example/manifest.json",
    "ftp://example.com/manifest.json",
    "file:///etc/passwd",
    "data:text/plain,hi",
    "not-a-url",
    "",
  ];
  for (const url of refused) {
    test(`refuses ${url}`, () => {
      expect(() => assertHttpsOrLoopback(url)).toThrow(/https or loopback/);
    });
  }
});
