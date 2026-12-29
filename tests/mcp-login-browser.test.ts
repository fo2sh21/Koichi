import { describe, expect, test } from "bun:test";
import type { SpawnOptions } from "node:child_process";
import { openInBrowser, validateBrowserUrl } from "../src/mcp/login/browser.ts";
import {
  formatCallbackError,
  generateLoginState,
  startCallbackServer,
  statesEqual,
} from "../src/mcp/login/callback.ts";

async function catchError(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

describe("browser launcher", () => {
  test("accepts https and loopback http, rejects unsafe schemes and public http", () => {
    expect(validateBrowserUrl(new URL("https://login.example.com/auth?a=1"))).toBe(
      "https://login.example.com/auth?a=1",
    );
    expect(validateBrowserUrl(new URL("http://127.0.0.1:4321/auth"))).toBe("http://127.0.0.1:4321/auth");
    expect(validateBrowserUrl(new URL("http://localhost:4321/auth"))).toBe("http://localhost:4321/auth");
    expect(validateBrowserUrl(new URL("http://[::1]:4321/auth"))).toBe("http://[::1]:4321/auth");

    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "http://example.com/auth",
      "https://user:pass@example.com/auth",
      `https://example.com/?p=${"a".repeat(9_000)}`,
    ]) {
      expect(() => validateBrowserUrl(new URL(bad))).toThrow();
    }
  });

  test("passes shell metacharacters as one unchanged argument with shell false", async () => {
    const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
    const hostile = new URL(
      "https://login.example.com/auth?a=$(id)&b='single'&c=\"double\"&d=%25&e=a^b&f=two words&g=line1%0Aline2",
    );
    const expected = new URL(hostile.href).href;

    await openInBrowser(hostile, {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return { unref() {} };
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("C:\\Windows\\System32\\rundll32.exe");
    expect(calls[0]!.args).toEqual(["url.dll,FileProtocolHandler", expected]);
    expect(calls[0]!.options).toMatchObject({
      shell: false,
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });

    await openInBrowser(hostile, {
      platform: "darwin",
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return { unref() {} };
      },
    });
    expect(calls[1]!.command).toBe("/usr/bin/open");
    expect(calls[1]!.args).toEqual([expected]);
    expect(calls[1]!.options.shell).toBe(false);
    expect(calls[1]!.args[0]).toContain("$(id)");
    expect(calls[1]!.args[0]).toContain("&");
    expect(calls[1]!.args[0]).toContain("%25");
    expect(calls[1]!.args[0]).toContain("^");
    expect(calls[1]!.args[0]).toContain("%20");
    expect(calls[1]!.args[0]).toContain("%0A");
  });

  test("converts non-ASCII login host to punycode xn-- form via URL", () => {
    const idn = new URL("https://bücher.example/auth");
    expect(idn.hostname).toBe("xn--bcher-kva.example");
    expect(validateBrowserUrl(idn)).toBe("https://xn--bcher-kva.example/auth");
  });

  test.if(process.platform !== "win32")("refuses xdg-open inside project folder on Linux", async () => {
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const project = mkdtempSync(join(tmpdir(), "koichi-xdg-"));
    try {
      const fake = join(project, "xdg-open");
      writeFileSync(fake, "#!/bin/sh\n");
      chmodSync(fake, 0o755);
      const err = await catchError(
        openInBrowser(new URL("https://login.example.com/auth"), {
          platform: "linux",
          projectRoot: project,
          env: { PATH: project },
          spawn: () => ({ unref() {} }),
        }),
      );
      expect(err?.message).toContain("browser launcher");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("callback server", () => {
  test("compares state in constant time with 32 random bytes", () => {
    const state = generateLoginState();
    expect(Buffer.from(state, "base64url").byteLength).toBe(32);
    expect(statesEqual(state, state)).toBe(true);
    expect(statesEqual(state, state.slice(0, -1) + (state.endsWith("A") ? "B" : "A"))).toBe(false);
    expect(statesEqual(state, "short")).toBe(false);
  });

  test("ignores wrong path, wrong method, and wrong state without ending wait", async () => {
    const state = generateLoginState();
    const cb = await startCallbackServer({ expectedState: state, maxIgnored: 5 });
    const waitPromise = cb.wait();

    try {
      const base = new URL(cb.redirectUrl);
      const wrongPath = await fetch(`${base.origin}/favicon.ico`);
      expect(wrongPath.status).toBe(404);
      expect(wrongPath.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await wrongPath.text()).not.toContain("favicon");

      const wrongMethod = await fetch(cb.redirectUrl, { method: "POST" });
      expect(wrongMethod.status).toBe(404);

      const wrongState = await fetch(`${cb.redirectUrl}?state=evil&code=bad-code-123456`);
      expect(wrongState.status).toBe(400);
      expect(wrongState.headers.get("referrer-policy")).toBe("no-referrer");
      const badBody = await wrongState.text();
      expect(badBody).not.toContain("evil");
      expect(badBody).not.toContain("bad-code-123456");

      const good = await fetch(`${cb.redirectUrl}?state=${encodeURIComponent(state)}&code=good-code-999999&iss=https%3A%2F%2Fauth.example`);
      expect(good.status).toBe(200);
      expect(good.headers.get("referrer-policy")).toBe("no-referrer");
      const goodBody = await good.text();
      expect(goodBody).not.toContain("good-code-999999");
      expect(goodBody).not.toContain(state);

      const result = await waitPromise;
      expect(result).toEqual({ code: "good-code-999999", iss: "https://auth.example" });
    } finally {
      await cb.close().catch(() => {});
    }
  });

  test("closes after too many unexpected requests", async () => {
    const state = generateLoginState();
    const cb = await startCallbackServer({ expectedState: state, maxIgnored: 2 });
    const errPromise = catchError(cb.wait());
    try {
      for (let i = 0; i < 3; i++) {
        await fetch(`${cb.redirectUrl}?state=wrong-${i}`).catch(() => {});
      }
      const err = await errPromise;
      expect(err?.message).toContain("Too many unexpected requests");
    } finally {
      await cb.close().catch(() => {});
    }
  });

  test("supports AbortSignal cancellation", async () => {
    const controller = new AbortController();
    const cb = await startCallbackServer({ expectedState: generateLoginState(), signal: controller.signal });
    const waitPromise = cb.wait();
    controller.abort();
    const err = await catchError(waitPromise);
    expect(err?.message).toContain("cancelled");
  });

  test("does not emit unhandled rejection if listener fails before wait() is called", async () => {
    const cb = await startCallbackServer({ expectedState: generateLoginState(), timeoutMs: 25 });
    await new Promise((r) => setTimeout(r, 60));
    const err = await catchError(cb.wait());
    expect(err?.message).toContain("timed out");
    await cb.close().catch(() => {});
  });

  test("cleans callback error text into short plain English", () => {
    expect(formatCallbackError("access_denied")).toBe("Login was denied or cancelled.");
    const cleaned = formatCallbackError("invalid_request", "<script>alert(1)</script>\n\rbad\ttext");
    expect(cleaned).not.toContain("<script>");
    expect(cleaned).not.toContain("\n");
    expect(cleaned.length).toBeLessThan(260);
  });
});
