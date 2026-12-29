import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckedFetch, KeychainStore } from "../src/mcp/link.ts";
import { assertResourceMatchesServer } from "../src/mcp/login/index.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((r) => {
          s.closeAllConnections?.();
          s.close(() => r());
        }),
    ),
  );
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export const fakeVal = (prefix: string, tag: string) => [prefix, "-", tag, "-value-9876543210"].join("");

export function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "koichi-login-harden-"));
  dirs.push(dir);
  return dir;
}

export class MemoryKeychain implements KeychainStore {
  readonly data = new Map<string, string>();
  async get(name: string): Promise<string | null> {
    return this.data.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    if (Buffer.byteLength(value, "utf8") > 2_560) {
      throw new Error("entry exceeds Windows limit");
    }
    this.data.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.data.delete(name);
  }
}

export async function catchError(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)) });
  res.end(text);
}

export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export function listenLocal(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export const localFetch: CheckedFetch = (url, init) => {
  const headers = new Headers(init?.headers);
  headers.set("connection", "close");
  return fetch(url, { ...init, headers, redirect: "manual" });
};

export async function driveCallback(authUrl: URL, code: string, iss?: string | null): Promise<void> {
  const back = new URL(authUrl.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", code);
  back.searchParams.set("state", authUrl.searchParams.get("state")!);
  if (iss !== null && iss !== undefined) back.searchParams.set("iss", iss);
  await fetch(back);
}

describe("login resource validation", () => {
  test("refuses resource addresses with user info or fragments and keeps normal ones working", () => {
    const serverUrl = new URL("https://mcp.example.com/api/v1");
    expect(assertResourceMatchesServer(serverUrl, "https://mcp.example.com/api").href).toBe(
      "https://mcp.example.com/api",
    );
    expect(assertResourceMatchesServer(serverUrl, "https://mcp.example.com/api/v1?x=a%23b").href).toBe(
      "https://mcp.example.com/api/v1?x=a%23b",
    );

    for (const bad of [
      "https://user:pass@mcp.example.com/api",
      "https://user@mcp.example.com/api",
      "https://mcp.example.com/api#frag",
      "https://mcp.example.com/api#",
    ]) {
      expect(() => assertResourceMatchesServer(serverUrl, bad)).toThrow("unsupported server address");
    }
  });
});
