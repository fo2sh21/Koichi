import { describe, expect, test } from "bun:test";
import { headerSecretParts } from "../src/outside/masked-values.ts";

describe("headerSecretParts", () => {
  test("returns what follows a login scheme word", () => {
    expect(headerSecretParts("Token abc-def-123456")).toEqual(["abc-def-123456"]);
  });

  test("ordinary list values teach no fragment that would blank out common text", () => {
    expect(headerSecretParts("text/event-stream, application/json")).toEqual([]);
    expect(headerSecretParts("application/json; charset=utf-8")).toEqual([]);
  });

  test("Basic with an empty user name gives the password and an empty password gives the user name", () => {
    const userSecret = ["Rt2", "Basic", "EmptyUser", "9988"].join("");
    const passSecret = ["Rt2", "Basic", "EmptyPass", "7766"].join("");
    const emptyUser = Buffer.from(`:${userSecret}`, "utf8").toString("base64");
    const emptyPass = Buffer.from(`${passSecret}:`, "utf8").toString("base64");
    expect(headerSecretParts(`Basic ${emptyUser}`, "Authorization")).toEqual([emptyUser, `:${userSecret}`, userSecret]);
    expect(headerSecretParts(`Basic ${emptyPass}`, "Proxy-Authorization")).toEqual([emptyPass, `${passSecret}:`, passSecret]);
    const normal = Buffer.from("maskuser:maskpass", "utf8").toString("base64");
    expect(headerSecretParts(`Basic ${normal}`, "Authorization")).toEqual([normal, "maskuser:maskpass", "maskpass"]);
  });

  test("Cookie and other name=value headers teach each value", () => {
    expect(headerSecretParts("session=abc12345; theme=dark", "Cookie")).toEqual(["abc12345", "dark"]);
    expect(headerSecretParts('token="secret9876"; other=two', "Cookie")).toEqual(["secret9876", "two"]);
    expect(headerSecretParts("token=eqsecret55", "X-Auth")).toEqual(["eqsecret55"]);
    expect(headerSecretParts("a=one; b=two, c=three", "X-Multi")).toEqual(["one", "two", "three"]);
    expect(headerSecretParts("Token tokenvalue123", "X-Auth")).toEqual(["tokenvalue123"]);
  });

  test("well-known non-secret headers teach no parts", () => {
    const ordinary: Array<[string, string]> = [
      ["Accept", "text/html;q=0.9, application/json"],
      ["Accept", "q=0.9"],
      ["Accept-Language", "en-US, en;q=0.9"],
      ["Content-Type", "application/json; charset=utf-8"],
      ["Content-Language", "en=US"],
      ["Cache-Control", "max-age=31536000, no-cache"],
      ["Cache-Control", "max-age=31536000"],
      ["User-Agent", "a=b"],
      ["Prefer", "respond-async, wait=100"],
      ["Prefer", "wait=100"],
      ["MCP-Session-Id", "x=1"],
    ];
    for (const [name, value] of ordinary) expect(headerSecretParts(value, name)).toEqual([]);
  });
});
