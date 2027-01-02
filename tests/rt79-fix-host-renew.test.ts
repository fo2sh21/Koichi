import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuietLogin, loginToServer } from "../src/mcp/login/index.ts";
import { MemoryKeychain } from "./mcp-http-fixture.ts";
import {
  PUBLIC_API_ORIGIN,
  PUBLIC_MCP_URL,
  drivePublicLoginCallback,
  loginValue,
  startPublicLoginEnv,
} from "./mcp-login-public-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("fix: renewal with a login service on another approved host", () => {
  test("a normal server renews with its login service on another approved host without logging in again", async () => {
    const env = startPublicLoginEnv();
    const stateDir = mkdtempSync(join(tmpdir(), "rt79-fix-host-renew-"));
    dirs.push(stateDir);
    const keychain = new MemoryKeychain();
    const identity = { server: "api", address: PUBLIC_MCP_URL, layer: "user" } as const;
    let clock = 1_000_000;
    let opened = 0;
    await loginToServer({
      identity,
      fetch: env.fetch,
      keychain,
      stateDir,
      now: () => clock,
      confirm: async () => true,
      open: async (url) => {
        opened += 1;
        await drivePublicLoginCallback(url);
      },
    });
    const quiet = createQuietLogin({ identity, fetch: env.fetch, keychain, stateDir, now: () => clock });
    expect(await quiet.access()).toBe(loginValue("acc", "1"));
    expect(opened).toBe(1);

    clock += 3_600_000 - 30_000;
    expect(await quiet.access()).toBe(loginValue("acc", "2"));
    expect(opened).toBe(1);
    const registrations = env.requests.filter((r) => new URL(r.url).pathname === "/register");
    expect(registrations).toHaveLength(1);
    const tokenCalls = env.requests.filter((r) => new URL(r.url).pathname === "/token");
    expect(tokenCalls).toHaveLength(2);
    expect(tokenCalls[1]!.url.startsWith(PUBLIC_API_ORIGIN)).toBe(true);
  });
});
