import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ensureSafeDir, localKeyDir, writeTmpThenRename } from "../../core/state-dir.ts";

export interface KeyBackend {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

const NAME_RE = /^[a-z0-9-]+$/;

function checkedName(name: string): string {
  if (!NAME_RE.test(name)) throw new Error(`invalid key name: ${name}`);
  return name;
}

export function fileKeyBackend(dir: string): KeyBackend {
  ensureSafeDir(dir);
  return {
    async get(name: string): Promise<string | null> {
      checkedName(name);
      const target = join(dir, name);
      if (!existsSync(target)) return null;
      return readFileSync(target, "utf8");
    },
    async set(name: string, value: string): Promise<void> {
      checkedName(name);
      ensureSafeDir(dir);
      const target = join(dir, name);
      const tmp = join(dir, `.tmp-${name}-${process.pid}-${Date.now()}`);
      writeTmpThenRename(tmp, target, Buffer.from(value, "utf8"), 0o600);
    },
    async delete(name: string): Promise<void> {
      checkedName(name);
      const target = join(dir, name);
      try {
        if (existsSync(target)) unlinkSync(target);
      } catch {}
    },
  };
}

type BunSecrets = {
  get(opts: { service: string; name: string }): string | null | Promise<string | null>;
  set(opts: { service: string; name: string; value: string }): unknown | Promise<unknown>;
  delete(opts: { service: string; name: string }): unknown | Promise<unknown>;
};

function loadBunSecrets(): BunSecrets {
  const g = globalThis as { Bun?: { secrets?: BunSecrets } };
  if (!g.Bun || !g.Bun.secrets) throw new Error("Bun.secrets is not available");
  return g.Bun.secrets;
}

export function secretsKeyBackend(service: string): KeyBackend {
  return {
    async get(name: string): Promise<string | null> {
      checkedName(name);
      return (await loadBunSecrets().get({ service, name })) ?? null;
    },
    async set(name: string, value: string): Promise<void> {
      checkedName(name);
      await loadBunSecrets().set({ service, name, value });
    },
    async delete(name: string): Promise<void> {
      checkedName(name);
      await loadBunSecrets().delete({ service, name });
    },
  };
}

export function defaultKeyBackend(): KeyBackend {
  try {
    const secrets = loadBunSecrets();
    const probe = secrets.get({ service: "koichi", name: "__probe__" }) as unknown;
    if (probe !== null && typeof probe === "object" && "then" in (probe as Record<string, unknown>)) {
      (probe as Promise<unknown>).catch(() => {});
      return fileKeyBackend(localKeyDir());
    }
    return secretsKeyBackend("koichi");
  } catch {
    return fileKeyBackend(localKeyDir());
  }
}
