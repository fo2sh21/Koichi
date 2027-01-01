import { norm } from "../../tools/contracts.ts";
import { normalizeExtension, type LspConfigInput } from "./registry.ts";
import { chooseServer, type ChosenServer } from "./resolve.ts";

export const DEFAULT_CHOOSE_CACHE_TTL_MS = 30_000;
export const DEFAULT_CHOOSE_CACHE_MAX = 64;

export interface ChooseServerCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly resolve?: typeof chooseServer;
}

export interface ChooseServerLookup {
  readonly chosen: ChosenServer | null;
  readonly fromCache: boolean;
}

export interface ChooseServerCache {
  get(ext: string, config: LspConfigInput | undefined, ctx: { projectRoot: string; env: Record<string, string | undefined> }): ChooseServerLookup;
  refresh(ext: string, config: LspConfigInput | undefined, ctx: { projectRoot: string; env: Record<string, string | undefined> }): ChosenServer | null;
  clear(): void;
  readonly size: number;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export function envCacheKey(
  env: Record<string, string | undefined>,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const upper = name.toUpperCase();
    const parts: string[][] = [];
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && v !== undefined) parts.push([k, v]);
    }
    return JSON.stringify(parts);
  }
  return env[name] ?? "";
}

function cacheKey(
  ext: string,
  config: LspConfigInput | undefined,
  ctx: { projectRoot: string; env: Record<string, string | undefined> },
): string {
  const pathVal = envCacheKey(ctx.env, "PATH");
  const pathextVal = envCacheKey(ctx.env, "PATHEXT");
  return `${normalizeExtension(ext)}\0${norm(ctx.projectRoot)}\0${pathVal}\0${pathextVal}\0${canonicalJson(config ?? null)}`;
}

export function createChooseServerCache(opts: ChooseServerCacheOptions = {}): ChooseServerCache {
  const ttlMs = opts.ttlMs ?? DEFAULT_CHOOSE_CACHE_TTL_MS;
  const maxEntries = opts.maxEntries ?? DEFAULT_CHOOSE_CACHE_MAX;
  const now = opts.now ?? Date.now;
  const resolveFn = opts.resolve ?? chooseServer;
  const entries = new Map<string, { value: ChosenServer | null; expiresAt: number }>();

  const store = (key: string, value: ChosenServer | null): void => {
    entries.delete(key);
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    entries.set(key, { value, expiresAt: now() + ttlMs });
  };

  return {
    get(ext, config, ctx) {
      const key = cacheKey(ext, config, ctx);
      const hit = entries.get(key);
      if (hit) {
        if (now() < hit.expiresAt) {
          entries.delete(key);
          entries.set(key, hit);
          return { chosen: hit.value, fromCache: true };
        }
        entries.delete(key);
      }
      const chosen = resolveFn(ext, config, ctx);
      store(key, chosen);
      return { chosen, fromCache: false };
    },
    refresh(ext, config, ctx) {
      const key = cacheKey(ext, config, ctx);
      const chosen = resolveFn(ext, config, ctx);
      store(key, chosen);
      return chosen;
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

export const defaultChooseServerCache: ChooseServerCache = createChooseServerCache();
