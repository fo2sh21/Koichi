import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoginIdentity } from "../src/mcp/login/index.ts";
import { loginToServer } from "../src/mcp/login/index.ts";
import { MemoryKeychain } from "./mcp-http-fixture.ts";
import {
  PUBLIC_MCP_URL,
  catchLoginError,
  drivePublicLoginCallback,
  startPublicLoginEnv,
  type PublicLoginEnv,
} from "./mcp-login-public-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const identity: LoginIdentity = { server: "api", address: PUBLIC_MCP_URL, layer: "user" };

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "koichi-login-registration-"));
  dirs.push(dir);
  return dir;
}

function attemptLogin(env: PublicLoginEnv, keychain: MemoryKeychain, stateDir: string): Promise<void> {
  return loginToServer({
    identity,
    fetch: env.fetch,
    keychain,
    stateDir,
    confirm: async () => true,
    open: (url) => drivePublicLoginCallback(url),
  });
}

describe("registration refused by the login service", () => {
  test("a 401 or 403 says the service does not let new apps sign in, and other failures keep today's message", async () => {
    for (const status of [401, 403]) {
      const env = startPublicLoginEnv({ registrationStatus: status });
      const keychain = new MemoryKeychain();
      const err = await catchLoginError(attemptLogin(env, keychain, makeStateDir()));
      expect(err?.message).toBe(
        'The login service api.example.com does not let new apps sign in, so Koichi cannot log in to "api".',
      );
      expect(err?.message).not.toContain("Forbidden");
      expect(keychain.data.size).toBe(0);
      expect(env.requests.some((r) => r.url.endsWith("/token"))).toBe(false);
    }

    const env = startPublicLoginEnv({ registrationStatus: 400 });
    const keychain = new MemoryKeychain();
    const stateDir = makeStateDir();
    const err = await catchLoginError(attemptLogin(env, keychain, stateDir));
    expect(err?.message).toBe("The login server rejected app registration (HTTP 400).");
    expect(keychain.data.size).toBe(0);

    env.state.registrationStatus = 201;
    await attemptLogin(env, keychain, stateDir);
    expect(keychain.data.size).toBeGreaterThan(0);
  });
});
