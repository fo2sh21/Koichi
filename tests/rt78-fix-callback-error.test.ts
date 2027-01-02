import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { formatCallbackError, generateLoginState, startCallbackServer } from "../src/mcp/login/index.ts";

setDefaultTimeout(20_000);

describe("fix: markup is removed from the callback error too", () => {
  test("HTML placed in the callback error code is stripped from the message too", async () => {
    const state = generateLoginState();
    const server = await startCallbackServer({ expectedState: state });
    try {
      const back = new URL(server.redirectUrl);
      back.searchParams.set("state", state);
      back.searchParams.set("error", "<b>bad_error</b><img src=x onerror=alert(1)>");
      const response = await fetch(back);
      const page = await response.text();
      const result = await server.wait();
      const message = formatCallbackError(result.error!);
      expect(page).not.toContain("<b>");
      expect(message).not.toContain("<b>");
      expect(message).not.toContain("<img");
      expect(message).not.toContain("onerror=");
    } finally {
      await server.close();
    }
  });

  test("HTML around a known callback error code is removed before looking it up", () => {
    expect(formatCallbackError("<b>access_denied</b>")).toBe("Login was denied or cancelled.");
  });
});
