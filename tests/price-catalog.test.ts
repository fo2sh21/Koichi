import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PRICE_TTL_MS,
  loadPriceCatalog,
  lookupCost,
  parsePriceCatalog,
  type Cost,
  type PriceCatalog,
} from "../src/providers/price-catalog.ts";
import { updatePriceSnapshot } from "../scripts/update-price-snapshot.ts";

const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "price-catalog-test-"));
  tempDirs.push(dir);
  return dir;
}

function cacheFilePath(stateDir: string): string {
  return join(stateDir, "prices", "models-dev.json");
}

function writeCacheFile(
  stateDir: string,
  payload: { fetchedAtMs: number; etag?: string; body: unknown },
): void {
  const path = cacheFilePath(stateDir);
  mkdirSync(join(stateDir, "prices"), { recursive: true });
  writeFileSync(path, JSON.stringify(payload), "utf8");
}

function makeCost(inputPrice: number, outputPrice: number): Cost {
  return {
    text: {
      input: { price: inputPrice },
      output: { price: outputPrice },
    },
  };
}

function makeCatalog(providerId: string, modelId: string, inputPrice: number, outputPrice: number): PriceCatalog {
  return {
    [providerId]: {
      models: {
        [modelId]: { cost: makeCost(inputPrice, outputPrice) },
      },
    },
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("parsePriceCatalog and lookupCost", () => {
  test("returns null for non-object or empty catalogs", () => {
    expect(parsePriceCatalog(null)).toBeNull();
    expect(parsePriceCatalog(undefined)).toBeNull();
    expect(parsePriceCatalog([])).toBeNull();
    expect(parsePriceCatalog("not json")).toBeNull();
    expect(parsePriceCatalog(123)).toBeNull();
    expect(parsePriceCatalog({})).toBeNull();
    expect(parsePriceCatalog({ deepseek: { models: {} } })).toBeNull();
    expect(parsePriceCatalog({ deepseek: { models: { bad: { cost: { text: {} } } } } })).toBeNull();
  });

  test("skips bad models while keeping valid ones and trims extra fields", () => {
    const raw = {
      deepseek: {
        id: "deepseek",
        name: "DeepSeek",
        models: {
          "no-cost": { name: "Free" },
          "bad-price": { cost: { text: { input: { price: "nope" }, output: { price: 1 } } } },
          "negative-price": { cost: { text: { input: { price: -1 }, output: { price: 1 } } } },
          "bad-cache": { cost: { text: { input: { price: 1, cache: { read: "bad" } }, output: { price: 2 } } } },
          "bad-multiplier": { cost: { text: { input: { price: 1 }, output: { price: 2 } }, multipliers: [{ when: {}, factor: "2x" }] } },
          "valid-model": {
            id: "valid-model",
            cost: {
              unit: "per-million-tokens",
              web_search: { price: 5 },
              text: {
                input: {
                  price: 0.15,
                  cache: { read: 0.003, write: { "5m": 0.2, "1h": 0.3 }, explicit: { read: 0.001 }, storage: 1 },
                  overrides: [{ when: { context: { gt: 128000 } }, price: 0.3, cache: { read: 0.01 } }],
                },
                output: {
                  price: 0.6,
                  reasoning: 0.6,
                  overrides: [{ when: { context: { gt: 128000 } }, price: 1.2, reasoning: 1.2 }],
                },
              },
              multipliers: [
                { when: { utc_hours: { gte: "14:00" } }, factor: 0.5 },
                { when: { service_tier: { equals: "priority" } }, factor: { text: { input: { price: 1.25 } } } },
              ],
            },
          },
        },
      },
      "empty-provider": {
        models: {
          broken: { cost: null },
        },
      },
    };

    const parsed = parsePriceCatalog(raw);
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!)).toEqual(["deepseek"]);
    expect(Object.keys(parsed!.deepseek!.models)).toEqual(["valid-model"]);
    expect(lookupCost(parsed!, "deepseek", "valid-model")).toEqual({
      text: {
        input: {
          price: 0.15,
          cache: { read: 0.003, write: { "5m": 0.2, "1h": 0.3 } },
          overrides: [{ when: { context: { gt: 128000 } }, price: 0.3, cache: { read: 0.01 } }],
        },
        output: {
          price: 0.6,
          overrides: [{ when: { context: { gt: 128000 } }, price: 1.2 }],
        },
      },
      multipliers: [
        { when: { utc_hours: { gte: "14:00" } }, factor: 0.5 },
        { when: { service_tier: { equals: "priority" } }, factor: { text: { input: { price: 1.25 } } } },
      ],
    });
    expect(lookupCost(parsed!, "deepseek", "bad-price")).toBeUndefined();
    expect(lookupCost(parsed!, "toString", "valid-model")).toBeUndefined();
    expect(lookupCost(parsed!, "deepseek", "toString")).toBeUndefined();
  });
});

describe("loadPriceCatalog", () => {
  test("starts from bundled snapshot when cache is missing", async () => {
    const stateDir = makeStateDir();
    let fetchCalls = 0;
    const loaded = loadPriceCatalog({
      stateDir,
      fetchEnabled: false,
      fetch: (async () => {
        fetchCalls++;
        return jsonResponse({});
      }) as unknown as typeof fetch,
      nowMs: () => 1_000_000,
      warn: () => {},
    });

    expect(loaded.source).toBe("snapshot");
    expect(loaded.fetchedAtMs).toBeUndefined();
    expect(fetchCalls).toBe(0);
    expect(lookupCost(loaded.catalog, "deepseek", "deepseek-flash")).toBeDefined();
    expect(lookupCost(loaded.catalog, "opencode-go", "mimo-v2.5-pro")).toBeDefined();
    expect(Object.keys(loaded.catalog).sort()).toEqual(["anthropic", "deepseek", "opencode", "opencode-go", "openrouter"]);
    await loaded.refresh();
    expect(fetchCalls).toBe(0);
  });

  test("starts from fresh cache with no fetch, and refresh() forces a fetch", async () => {
    const stateDir = makeStateDir();
    const fetchedAtMs = 10_000_000;
    writeCacheFile(stateDir, {
      fetchedAtMs,
      etag: '"v1"',
      body: makeCatalog("custom", "cached-model", 1.5, 3.0),
    });

    let fetchCalls = 0;
    const loaded = loadPriceCatalog({
      stateDir,
      fetchEnabled: true,
      nowMs: () => fetchedAtMs + DEFAULT_PRICE_TTL_MS - 1,
      fetch: (async () => {
        fetchCalls++;
        return jsonResponse(makeCatalog("custom", "forced-model", 2.0, 4.0), 200, { etag: '"v2"' });
      }) as unknown as typeof fetch,
      warn: () => {},
    });

    expect(loaded.source).toBe("cache");
    expect(loaded.fetchedAtMs).toBe(fetchedAtMs);
    expect(lookupCost(loaded.catalog, "custom", "cached-model")).toEqual(makeCost(1.5, 3.0));
    expect(fetchCalls).toBe(0);

    await loaded.refresh();
    expect(fetchCalls).toBe(1);
    expect(loaded.source).toBe("fetched");
    expect(lookupCost(loaded.catalog, "custom", "forced-model")).toEqual(makeCost(2.0, 4.0));
  });

  test("stale cache triggers background fetch sending If-None-Match", async () => {
    const stateDir = makeStateDir();
    const fetchedAtMs = 1_000;
    writeCacheFile(stateDir, {
      fetchedAtMs,
      etag: '"etag-123"',
      body: makeCatalog("deepseek", "old-model", 0.5, 1.5),
    });

    const seenHeaders: Record<string, string>[] = [];
    let resolveFetch!: () => void;
    const fetchDone = new Promise<void>((r) => {
      resolveFetch = r;
    });

    const loaded = loadPriceCatalog({
      stateDir,
      fetchEnabled: true,
      nowMs: () => fetchedAtMs + DEFAULT_PRICE_TTL_MS + 1,
      fetch: (async (_url: string, init?: RequestInit) => {
        const hdrs = new Headers(init?.headers);
        seenHeaders.push({ ifNoneMatch: hdrs.get("If-None-Match") ?? "" });
        resolveFetch();
        return new Response(null, { status: 304 });
      }) as unknown as typeof fetch,
      warn: () => {},
    });

    expect(loaded.source).toBe("cache");
    await fetchDone;
    await loaded.refresh();
    expect(seenHeaders).toEqual([{ ifNoneMatch: '"etag-123"' }]);
  });

  test("304 keeps the cached body and updates fetchedAtMs", async () => {
    const stateDir = makeStateDir();
    const oldTime = 1_000;
    const newTime = oldTime + DEFAULT_PRICE_TTL_MS + 5_000;
    const body = makeCatalog("deepseek", "cached-ds", 0.25, 0.75);
    writeCacheFile(stateDir, {
      fetchedAtMs: oldTime,
      etag: '"etag-old"',
      body,
    });

    const warnings: string[] = [];
    const loaded = loadPriceCatalog({
      stateDir,
      fetchEnabled: true,
      nowMs: () => newTime,
      fetch: (async () => new Response(null, { status: 304 })) as unknown as typeof fetch,
      warn: (msg) => warnings.push(msg),
    });

    await loaded.refresh();
    expect(warnings).toEqual([]);
    expect(loaded.source).toBe("cache");
    expect(loaded.fetchedAtMs).toBe(newTime);
    expect(lookupCost(loaded.catalog, "deepseek", "cached-ds")).toEqual(makeCost(0.25, 0.75));

    const persisted = JSON.parse(readFileSync(cacheFilePath(stateDir), "utf8")) as {
      fetchedAtMs: number;
      etag?: string;
      body: PriceCatalog;
    };
    expect(persisted.fetchedAtMs).toBe(newTime);
    expect(persisted.etag).toBe('"etag-old"');
    expect(persisted.body).toEqual(body);
  });

  test("200 writes trimmed cache and swaps the catalog in place", async () => {
    const stateDir = makeStateDir();
    const now = 50_000_000;
    const loaded = loadPriceCatalog({
      stateDir,
      fetchEnabled: true,
      nowMs: () => now,
      fetch: (async () =>
        jsonResponse(
          {
            anthropic: {
              id: "anthropic",
              models: {
                "claude-next": {
                  name: "Claude Next",
                  cost: {
                    unit: "per-million",
                    text: {
                      input: { price: 3.0, cache: { read: 0.3 } },
                      output: { price: 15.0, reasoning: 15.0 },
                    },
                  },
                },
              },
            },
          },
          200,
          { etag: '"etag-fresh"' },
        )) as unknown as typeof fetch,
      warn: () => {},
    });

    const { catalog } = loaded;
    expect(loaded.source).toBe("snapshot");
    expect(lookupCost(catalog, "anthropic", "claude-next")).toBeUndefined();

    await loaded.refresh();
    expect(loaded.source).toBe("fetched");
    expect(loaded.fetchedAtMs).toBe(now);
    expect(lookupCost(catalog, "anthropic", "claude-next")).toEqual({
      text: {
        input: { price: 3.0, cache: { read: 0.3 } },
        output: { price: 15.0 },
      },
    });
    expect(lookupCost(catalog, "deepseek", "deepseek-flash")).toBeUndefined();

    const persisted = JSON.parse(readFileSync(cacheFilePath(stateDir), "utf8")) as {
      fetchedAtMs: number;
      etag?: string;
      body: Record<string, unknown>;
    };
    expect(persisted.fetchedAtMs).toBe(now);
    expect(persisted.etag).toBe('"etag-fresh"');
    expect(persisted.body).toEqual({
      anthropic: {
        models: {
          "claude-next": {
            cost: {
              text: {
                input: { price: 3.0, cache: { read: 0.3 } },
                output: { price: 15.0 },
              },
            },
          },
        },
      },
    });
  });

  test("500, thrown fetch, timeout, and malformed body each keep the old catalog and warn once", async () => {
    const cases: {
      name: string;
      fetch: typeof fetch;
      timeoutMs?: number;
      expectedReason: RegExp;
    }[] = [
      {
        name: "500 status",
        fetch: (async () => new Response("server error", { status: 500 })) as unknown as typeof fetch,
        expectedReason: /500|status/i,
      },
      {
        name: "thrown fetch",
        fetch: (async () => {
          throw new Error("ECONNRESET");
        }) as unknown as typeof fetch,
        expectedReason: /network/i,
      },
      {
        name: "timeout",
        timeoutMs: 15,
        fetch: ((_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          })) as unknown as typeof fetch,
        expectedReason: /timeout/i,
      },
      {
        name: "malformed json",
        fetch: (async () => new Response("{not-json", { status: 200 })) as unknown as typeof fetch,
        expectedReason: /malformed/i,
      },
      {
        name: "unparseable catalog body",
        fetch: (async () => jsonResponse({ bad: { models: {} } }, 200)) as unknown as typeof fetch,
        expectedReason: /malformed/i,
      },
    ];

    for (const c of cases) {
      const stateDir = makeStateDir();
      writeCacheFile(stateDir, {
        fetchedAtMs: 100,
        body: makeCatalog("deepseek", "keep-me", 1.1, 2.2),
      });
      const warnings: string[] = [];
      const loaded = loadPriceCatalog({
        stateDir,
        fetchEnabled: true,
        ttlMs: 50,
        timeoutMs: c.timeoutMs,
        nowMs: () => 500,
        fetch: c.fetch,
        warn: (msg) => warnings.push(msg),
      });

      await loaded.refresh();
      expect(warnings.length, c.name).toBe(1);
      expect(warnings[0], c.name).toMatch(c.expectedReason);
      expect(loaded.source, c.name).toBe("cache");
      expect(loaded.fetchedAtMs, c.name).toBe(100);
      expect(lookupCost(loaded.catalog, "deepseek", "keep-me"), c.name).toEqual(makeCost(1.1, 2.2));
    }
  });

  test("timeout fires even if fake fetch ignores AbortSignal", async () => {
    const stateDir = makeStateDir();
    const warnings: string[] = [];
    const loaded = loadPriceCatalog({
      stateDir,
      fetchEnabled: true,
      timeoutMs: 15,
      nowMs: () => 1000,
      fetch: (() => new Promise(() => {})) as unknown as typeof fetch,
      warn: (msg) => warnings.push(msg),
    });

    await loaded.refresh();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/timeout/i);
    expect(loaded.source).toBe("snapshot");
  });

  test("fetchEnabled: false never fetches even when cache is missing or stale", async () => {
    const stateDir = makeStateDir();
    writeCacheFile(stateDir, {
      fetchedAtMs: 0,
      body: makeCatalog("deepseek", "stale-but-usable", 0.4, 0.8),
    });
    let fetchCalls = 0;
    const loaded = loadPriceCatalog({
      stateDir,
      fetchEnabled: false,
      nowMs: () => 999_999_999,
      fetch: (async () => {
        fetchCalls++;
        return jsonResponse({});
      }) as unknown as typeof fetch,
      warn: () => {},
    });

    expect(loaded.source).toBe("cache");
    await loaded.refresh();
    expect(fetchCalls).toBe(0);
  });

  test("cache-write failure warns and still swaps the catalog", async () => {
    const stateDir = makeStateDir();
    const warnings: string[] = [];
    const loaded = loadPriceCatalog({
      stateDir,
      fetchEnabled: true,
      nowMs: () => 42_000,
      fetch: (async () => jsonResponse(makeCatalog("openrouter", "new-model", 0.9, 1.8))) as unknown as typeof fetch,
      writeFile: () => {
        throw new Error("ENOSPC");
      },
      warn: (msg) => warnings.push(msg),
    });

    await loaded.refresh();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/cache/i);
    expect(loaded.source).toBe("fetched");
    expect(lookupCost(loaded.catalog, "openrouter", "new-model")).toEqual(makeCost(0.9, 1.8));
  });
});

describe("updatePriceSnapshot", () => {
  test("refuses to write when fewer than 3 required providers are present or body fails to parse", async () => {
    const dir = makeStateDir();
    const outPath = join(dir, "snapshot.json");

    await expect(
      updatePriceSnapshot(
        (async () =>
          jsonResponse({
            deepseek: { models: { m: { cost: makeCost(1, 2) } } },
            opencode: { models: { m: { cost: makeCost(1, 2) } } },
          })) as unknown as typeof fetch,
        "https://example.test/api.json",
        outPath,
      ),
    ).rejects.toThrow(/only 2 of 5/);

    await expect(
      updatePriceSnapshot(
        (async () => jsonResponse({ broken: true })) as unknown as typeof fetch,
        "https://example.test/api.json",
        outPath,
      ),
    ).rejects.toThrow(/did not parse/);

    const okRes = await updatePriceSnapshot(
      (async () =>
        jsonResponse({
          "opencode-go": { models: { a: { cost: makeCost(1, 2) } } },
          opencode: { models: { b: { cost: makeCost(1, 2) } } },
          deepseek: { models: { c: { cost: makeCost(1, 2) } } },
          google: { models: { d: { cost: makeCost(1, 2) } } },
        })) as unknown as typeof fetch,
      "https://example.test/api.json",
      outPath,
    );
    expect(okRes.providers).toEqual(["opencode-go", "opencode", "deepseek"]);
    const written = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
    expect(Object.keys(written)).toEqual(["opencode-go", "opencode", "deepseek"]);
  });
});
