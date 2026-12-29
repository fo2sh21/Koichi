import { describe, expect, test } from "bun:test";
import { headerSecretParts } from "../src/outside/config-secrets.ts";

describe("headerSecretParts", () => {
  test("returns what follows a login scheme word", () => {
    expect(headerSecretParts("Token abc-def-123456")).toEqual(["abc-def-123456"]);
  });

  test("ordinary list values teach no fragment that would blank out common text", () => {
    expect(headerSecretParts("text/event-stream, application/json")).toEqual([]);
    expect(headerSecretParts("application/json; charset=utf-8")).toEqual([]);
  });
});
