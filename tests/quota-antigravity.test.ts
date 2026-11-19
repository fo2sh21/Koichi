import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseAntigravityQuota, readAntigravityQuota } from "../src/runtime/quota/antigravity.ts";
import { DISPLAY_QUOTA_SOURCES, enabledDisplaySources } from "../src/runtime/quota/registry.ts";

const FAKE_HOME = "/virtual-test-root/ag-user";
const DAEMON_DIR = join(FAKE_HOME, ".gemini", "antigravity", "daemon");
const FAKE_CSRF = "csrf-fixture-value-001";
const FAKE_PORT = 43219;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeHubFixtures(files: Record<string, { mtimeMs: number; content: string; isFile?: boolean }>) {
  return {
    homeDir: () => FAKE_HOME,
    listDir: (dir: string) => {
      if (dir !== DAEMON_DIR) throw new Error(`unexpected dir: ${dir}`);
      return Object.keys(files);
    },
    stat: (path: string) => {
      for (const [name, entry] of Object.entries(files)) {
        if (join(DAEMON_DIR, name) === path) {
          return {
            mtimeMs: entry.mtimeMs,
            ...(entry.isFile !== undefined ? { isFile: () => entry.isFile! } : {}),
          };
        }
      }
      throw new Error(`ENOENT: ${path}`);
    },
    readFile: (path: string) => {
      for (const [name, entry] of Object.entries(files)) {
        if (join(DAEMON_DIR, name) === path) return entry.content;
      }
      throw new Error(`ENOENT: ${path}`);
    },
  };
}

describe("parseAntigravityQuota", () => {
  test("parses response groups and buckets using bucketId and remainingFraction", () => {
    const windows = parseAntigravityQuota({
      response: {
        groups: [
          {
            displayName: "Gemini",
            buckets: [
              {
                bucketId: "gemini-5h",
                window: "5h",
                remainingFraction: 0.68,
                resetTime: "2026-11-19T10:51:43Z",
              },
              {
                bucketId: "gemini-weekly",
                window: "weekly",
                remainingFraction: 0.25,
                resetTime: "2026-11-24T00:00:00Z",
              },
            ],
          },
          {
            displayName: "Claude",
            buckets: [
              {
                bucketId: "claude-5h",
                window: "5h",
                remainingFraction: 0,
                resetTime: "2026-11-19T12:00:00Z",
              },
            ],
          },
        ],
      },
    });

    expect(windows).toEqual([
      { id: "gemini-5h", percent: 32, resetsAt: "2026-11-19T10:51:43Z", limited: false, confidence: "reported" },
      { id: "gemini-weekly", percent: 75, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
      { id: "claude-5h", percent: 100, resetsAt: "2026-11-19T12:00:00Z", limited: true, confidence: "reported" },
    ]);
  });

  test("clamps out-of-range remainingFraction and marks negative fraction as limited", () => {
    const windows = parseAntigravityQuota({
      response: {
        groups: [
          {
            displayName: "Group",
            buckets: [
              { bucketId: "over-used", window: "5h", remainingFraction: -0.2, resetTime: "2026-11-19T10:51:43Z" },
              { bucketId: "over-full", window: "weekly", remainingFraction: 1.4, resetTime: "bad-date" },
            ],
          },
        ],
      },
    });

    expect(windows).toEqual([
      { id: "over-used", percent: 100, resetsAt: "2026-11-19T10:51:43Z", limited: true, confidence: "reported" },
      { id: "over-full", percent: 0, resetsAt: null, limited: false, confidence: "reported" },
    ]);
  });

  test("skips buckets with non-finite remainingFraction and returns null when none parse", () => {
    const partial = parseAntigravityQuota({
      response: {
        groups: [
          {
            displayName: "Mixed",
            buckets: [
              { bucketId: "bad-nan", window: "5h", remainingFraction: Number.NaN, resetTime: "2026-11-19T10:51:43Z" },
              { bucketId: "bad-inf", window: "5h", remainingFraction: Number.POSITIVE_INFINITY },
              { bucketId: "bad-str", window: "5h", remainingFraction: "0.5" },
              { bucketId: "", window: "5h", remainingFraction: 0.5 },
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5, resetTime: "2026-11-19T10:51:43Z" },
            ],
          },
        ],
      },
    });
    expect(partial).toEqual([
      { id: "gemini-5h", percent: 50, resetsAt: "2026-11-19T10:51:43Z", limited: false, confidence: "reported" },
    ]);

    expect(
      parseAntigravityQuota({
        response: {
          groups: [
            {
              displayName: "AllBad",
              buckets: [
                { bucketId: "bad-nan", window: "5h", remainingFraction: Number.NaN },
                { bucketId: "bad-inf", window: "weekly", remainingFraction: Number.NEGATIVE_INFINITY },
              ],
            },
          ],
        },
      }),
    ).toBeNull();
  });

  test("returns null for malformed top-level shapes", () => {
    expect(parseAntigravityQuota(null)).toBeNull();
    expect(parseAntigravityQuota({})).toBeNull();
    expect(parseAntigravityQuota({ response: {} })).toBeNull();
    expect(parseAntigravityQuota({ response: { groups: [] } })).toBeNull();
    expect(parseAntigravityQuota({ response: { groups: [{ displayName: "Empty", buckets: [] }] } })).toBeNull();
  });
});

describe("readAntigravityQuota", () => {
  test("picks newest hub_*.json by mtime and posts expected ConnectRPC request without leaking credentials", async () => {
    const olderContent = JSON.stringify({ httpPort: 11111, csrfToken: "old-csrf-do-not-use" });
    const newerContent = JSON.stringify({ httpPort: FAKE_PORT, csrfToken: FAKE_CSRF, extra: "hub-secret-blob" });
    const fsDeps = makeHubFixtures({
      "other.json": { mtimeMs: 9999, content: JSON.stringify({ httpPort: 22222, csrfToken: "wrong-file" }) },
      "hub_dir.json": { mtimeMs: 9999, content: "ignored", isFile: false },
      "hub_old.json": { mtimeMs: 1000, content: olderContent },
      "hub_newest.json": { mtimeMs: 5000, content: newerContent },
      "hub_mid.json": { mtimeMs: 3000, content: olderContent },
    });

    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonResponse({
        response: {
          groups: [
            {
              displayName: "Gemini",
              buckets: [
                {
                  bucketId: "gemini-5h",
                  window: "5h",
                  remainingFraction: 0.68,
                  resetTime: "2026-11-19T10:51:43Z",
                },
              ],
            },
          ],
        },
      });
    }) as unknown as typeof fetch;

    const logs: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let result;
    try {
      result = await readAntigravityQuota({
        ...fsDeps,
        fetch: fakeFetch,
        nowMs: () => 1700000000000,
      });
    } finally {
      console.log = origLog;
      console.error = origError;
    }

    expect(seenUrl).toBe(
      `http://127.0.0.1:${FAKE_PORT}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
    );
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.body).toBe("{}");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Connect-Protocol-Version"]).toBe("1");
    expect(headers["x-codeium-csrf-token"]).toBe(FAKE_CSRF);

    expect(result).toEqual({
      source: "antigravity",
      fetchedAtMs: 1700000000000,
      windows: [
        {
          id: "gemini-5h",
          percent: 32,
          resetsAt: "2026-11-19T10:51:43Z",
          limited: false,
          confidence: "reported",
        },
      ],
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(FAKE_CSRF);
    expect(serialized).not.toContain(String(FAKE_PORT));
    expect(serialized).not.toContain("hub-secret-blob");
    expect(logs).toEqual([]);
  });

  test("returns network with start Antigravity hint when daemon dir or hub file is missing", async () => {
    const missingDir = await readAntigravityQuota({
      homeDir: () => FAKE_HOME,
      listDir: () => {
        throw new Error("ENOENT");
      },
      stat: () => ({ mtimeMs: 0 }),
      readFile: () => "",
      fetch: (async () => {
        throw new Error("should not fetch");
      }) as unknown as typeof fetch,
      nowMs: () => 100,
    });
    expect(missingDir).toEqual({
      source: "antigravity",
      fetchedAtMs: 100,
      error: { kind: "network", hint: "start Antigravity" },
    });

    const emptyDir = await readAntigravityQuota({
      ...makeHubFixtures({ "not_a_hub.json": { mtimeMs: 1000, content: "{}" } }),
      fetch: (async () => {
        throw new Error("should not fetch");
      }) as unknown as typeof fetch,
      nowMs: () => 200,
    });
    expect(emptyDir).toEqual({
      source: "antigravity",
      fetchedAtMs: 200,
      error: { kind: "network", hint: "start Antigravity" },
    });
  });

  test("returns malformed for corrupt or incomplete hub file without leaking file contents", async () => {
    for (const badContent of [
      `{not-json ${FAKE_CSRF} ${FAKE_PORT}`,
      JSON.stringify({ httpPort: 0, csrfToken: FAKE_CSRF }),
      JSON.stringify({ httpPort: FAKE_PORT, csrfToken: "" }),
      JSON.stringify({ httpPort: "43219", csrfToken: FAKE_CSRF }),
    ]) {
      const result = await readAntigravityQuota({
        ...makeHubFixtures({ "hub_1.json": { mtimeMs: 100, content: badContent } }),
        fetch: (async () => {
          throw new Error("should not fetch");
        }) as unknown as typeof fetch,
        nowMs: () => 300,
      });
      expect(result).toEqual({
        source: "antigravity",
        fetchedAtMs: 300,
        error: { kind: "malformed" },
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(FAKE_CSRF);
      expect(serialized).not.toContain(String(FAKE_PORT));
      expect(serialized).not.toContain(badContent);
    }
  });

  test("maps connection error to network with start Antigravity hint without leaking credentials", async () => {
    const hubContent = JSON.stringify({ httpPort: FAKE_PORT, csrfToken: FAKE_CSRF });
    const result = await readAntigravityQuota({
      ...makeHubFixtures({ "hub_1.json": { mtimeMs: 100, content: hubContent } }),
      fetch: (async () => {
        throw new Error(`ECONNREFUSED 127.0.0.1:${FAKE_PORT} ${FAKE_CSRF}`);
      }) as unknown as typeof fetch,
      nowMs: () => 400,
    });
    expect(result).toEqual({
      source: "antigravity",
      fetchedAtMs: 400,
      error: { kind: "network", hint: "start Antigravity" },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(FAKE_CSRF);
    expect(serialized).not.toContain(String(FAKE_PORT));
  });

  test("maps 401 and 403 to auth with sign in hint and 500 to http without leaking credentials", async () => {
    const hubContent = JSON.stringify({ httpPort: FAKE_PORT, csrfToken: FAKE_CSRF });
    for (const [status, expectedError] of [
      [401, { kind: "auth", hint: "sign in with Antigravity again" }],
      [403, { kind: "auth", hint: "sign in with Antigravity again" }],
      [500, { kind: "http", status: 500 }],
    ] as const) {
      const result = await readAntigravityQuota({
        ...makeHubFixtures({ "hub_1.json": { mtimeMs: 100, content: hubContent } }),
        fetch: (async () => new Response(`${FAKE_CSRF}:${FAKE_PORT}`, { status })) as unknown as typeof fetch,
        nowMs: () => 500,
      });
      expect(result).toEqual({
        source: "antigravity",
        fetchedAtMs: 500,
        error: expectedError,
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(FAKE_CSRF);
      expect(serialized).not.toContain(String(FAKE_PORT));
    }
  });

  test("maps bad JSON or empty buckets to malformed and abort to timeout without leaking credentials", async () => {
    const hubContent = JSON.stringify({ httpPort: FAKE_PORT, csrfToken: FAKE_CSRF });
    const badJson = await readAntigravityQuota({
      ...makeHubFixtures({ "hub_1.json": { mtimeMs: 100, content: hubContent } }),
      fetch: (async () => new Response(`{bad ${FAKE_CSRF} ${FAKE_PORT}`, { status: 200 })) as unknown as typeof fetch,
      nowMs: () => 600,
    });
    expect(badJson).toEqual({ source: "antigravity", fetchedAtMs: 600, error: { kind: "malformed" } });

    const allSkipped = await readAntigravityQuota({
      ...makeHubFixtures({ "hub_1.json": { mtimeMs: 100, content: hubContent } }),
      fetch: (async () =>
        jsonResponse({
          response: {
            groups: [{ displayName: "G", buckets: [{ bucketId: "b", remainingFraction: null }] }],
          },
        })) as unknown as typeof fetch,
      nowMs: () => 700,
    });
    expect(allSkipped).toEqual({ source: "antigravity", fetchedAtMs: 700, error: { kind: "malformed" } });

    const timedOut = await readAntigravityQuota({
      ...makeHubFixtures({ "hub_1.json": { mtimeMs: 100, content: hubContent } }),
      fetch: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing signal"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error(`aborted ${FAKE_CSRF}`)), { once: true });
        })) as unknown as typeof fetch,
      nowMs: () => 800,
      timeoutMs: 10,
    });
    expect(timedOut).toEqual({ source: "antigravity", fetchedAtMs: 800, error: { kind: "timeout" } });
    expect(JSON.stringify(timedOut)).not.toContain(FAKE_CSRF);
    expect(JSON.stringify(timedOut)).not.toContain(String(FAKE_PORT));
  });

  test("is registered in DISPLAY_QUOTA_SOURCES as restricted and opt-in", () => {
    const entry = DISPLAY_QUOTA_SOURCES.find((s) => s.name === "antigravity");
    expect(entry).toBeDefined();
    expect(entry?.restricted).toBe(true);
    expect(enabledDisplaySources(undefined).map((s) => s.provider)).not.toContain("antigravity");
    expect(enabledDisplaySources({ sources: { antigravity: { enabled: true } } }).map((s) => s.provider)).toContain(
      "antigravity",
    );
  });
});
