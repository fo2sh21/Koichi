import { describe, expect, test } from "bun:test";
import { formatCallbackError } from "../src/mcp/login/callback.ts";
import { registerLoadedSecret, scrubStringWithFlag } from "../src/core/scrub.ts";
import { cleanMessageText, registerSecretFields } from "../src/mcp/login/urls.ts";
import { cleanMcpLine } from "../src/runtime/mcp-login-command.ts";

const FORMAT_CHARS = /[\u202a-\u202e\u2066-\u2069\u200b-\u200f\u061c\ufeff]/;

describe("login error text", () => {
  test("hides JSON secret fields and removes direction and zero-width characters", () => {
    const fake = ["acc", "TXT", "9988776655"].join("_");
    const raw = `bad \u202e\u200b {"access_token":"${fake}","note":"retry later"} \u2066end\u2069`;
    const viaCallback = formatCallbackError("server_error", raw);
    expect(viaCallback).toContain("The login server had an error.");
    expect(viaCallback).toContain("retry later");
    expect(viaCallback).not.toContain(fake);
    expect(viaCallback).not.toMatch(FORMAT_CHARS);

    const viaLine = cleanMcpLine(`error ${raw}`);
    expect(viaLine).toContain("retry later");
    expect(viaLine).not.toContain(fake);
    expect(viaLine).not.toMatch(FORMAT_CHARS);

    const nested = cleanMessageText(JSON.stringify({ error: "bad", detail: { client_secret: fake } }));
    expect(nested).not.toContain(fake);
    expect(nested).toContain("bad");
  });

  test("an invisible character inside a learned value does not hide it from the scrubber", () => {
    const fake = ["zwsp", "split", "5566778899"].join("");
    registerLoadedSecret(fake);
    const split = `failed for ${fake.slice(0, 7)}\u200b${fake.slice(7)} today`;
    for (const shown of [cleanMessageText(split), cleanMcpLine(split)]) {
      expect(shown).not.toContain(fake);
      expect(shown).toContain("today");
    }
  });

  test("a top-level login value is learned even after a large nested part", () => {
    const fake = ["late", "field", "1122334455"].join("");
    registerSecretFields({ junk: Array.from({ length: 2000 }, (_, i) => ({ i })), access_token: fake });
    expect(scrubStringWithFlag(`got ${fake}`).out).not.toContain(fake);
  });

  test("keeps ordinary messages readable", () => {
    expect(formatCallbackError("server_error", "The service is restarting. Try again in a minute.")).toBe(
      "The login server had an error. The service is restarting. Try again in a minute.",
    );
    expect(cleanMcpLine("MCP server \"api\" needs you to log in")).toBe("MCP server \"api\" needs you to log in");
  });
});
