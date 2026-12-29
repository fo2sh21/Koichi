import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeychainStore } from "../src/mcp/link.ts";
import { MAX_ENTRY_BYTES, PIECE_MAX_BYTES, deleteEntry, readEntry, writeEntry } from "../src/mcp/login/entries.ts";
import { issuerEntryName, issuerKeyHash, keyEntryName, loginIdentityKey } from "../src/mcp/login/identity.ts";
import { KEYCHAIN_SERVICE, NO_KEYCHAIN_MESSAGE, systemKeychain } from "../src/mcp/login/keychain.ts";

const WINDOWS_LIMIT_BYTES = 2_560;

class MemoryKeychain implements KeychainStore {
  readonly data = new Map<string, string>();
  readonly writes: Array<{ name: string; bytes: number }> = [];
  failAtWrite: number | null = null;
  writeCount = 0;

  async get(name: string): Promise<string | null> {
    return this.data.get(name) ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > WINDOWS_LIMIT_BYTES) {
      throw new Error(`entry exceeds ${WINDOWS_LIMIT_BYTES} bytes (${bytes})`);
    }
    this.writeCount += 1;
    if (this.failAtWrite !== null && this.writeCount === this.failAtWrite) {
      throw new Error("simulated crash");
    }
    this.writes.push({ name, bytes });
    this.data.set(name, value);
  }

  async delete(name: string): Promise<boolean> {
    return this.data.delete(name);
  }
}

async function catchError(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

describe("systemKeychain", () => {
  test("returns null when Bun.secrets is absent", () => {
    const bunGlobal = (globalThis as { Bun: { secrets?: unknown } }).Bun;
    const prevSecrets = bunGlobal.secrets;
    bunGlobal.secrets = undefined;
    try {
      expect(systemKeychain()).toBeNull();
    } finally {
      bunGlobal.secrets = prevSecrets;
    }
  });

  test("wraps Bun.secrets with fixed service name and plain errors", async () => {
    const calls: unknown[] = [];
    let shouldFail = false;
    const fakeSecrets = {
      async get(opts: { service: string; name: string }) {
        calls.push(["get", opts]);
        if (shouldFail) throw new Error("native-internal-leak");
        return "stored-value";
      },
      async set(opts: { service: string; name: string; value: string }) {
        calls.push(["set", opts]);
        if (shouldFail) throw new Error("native-internal-leak");
      },
      async delete(opts: { service: string; name: string }) {
        calls.push(["delete", opts]);
        if (shouldFail) throw new Error("native-internal-leak");
        return true;
      },
    };
    const bunGlobal = (globalThis as { Bun: { secrets?: unknown } }).Bun;
    const prevSecrets = bunGlobal.secrets;
    bunGlobal.secrets = fakeSecrets;
    try {
      const store = systemKeychain();
      expect(store).not.toBeNull();
      expect(await store!.get("acct")).toBe("stored-value");
      await store!.set("acct", "val");
      expect(await store!.delete("acct")).toBe(true);
      expect(calls).toEqual([
        ["get", { service: KEYCHAIN_SERVICE, name: "acct" }],
        ["set", { service: KEYCHAIN_SERVICE, name: "acct", value: "val" }],
        ["delete", { service: KEYCHAIN_SERVICE, name: "acct" }],
      ]);

      shouldFail = true;
      for (const op of [store!.get("acct"), store!.set("acct", "val"), store!.delete("acct")]) {
        const err = await catchError(op);
        expect(err?.message).toBe(NO_KEYCHAIN_MESSAGE);
      }
    } finally {
      bunGlobal.secrets = prevSecrets;
    }
  });
});

describe("chunked keychain entries", () => {
  test("splits large values under 2000 UTF-8 bytes and reads them back intact", async () => {
    const store = new MemoryKeychain();
    const payload = {
      text: "a".repeat(12_000),
      unicode: "🔑é日本語".repeat(500),
    };
    await writeEntry(store, "mcp:test", payload);
    for (const value of store.data.values()) {
      expect(Buffer.byteLength(value, "utf8")).toBeLessThanOrEqual(PIECE_MAX_BYTES);
    }
    const read = await readEntry<typeof payload>(store, "mcp:test");
    expect(read).toEqual(payload);
    // Only index and current pieces remain after clean write.
    const keys = [...store.data.keys()];
    expect(keys.some((k) => k.endsWith(":next"))).toBe(false);
    expect(keys.filter((k) => k.includes(":p:")).length).toBeGreaterThan(5);
  });

  test("rejects values larger than 64 KB without writing", async () => {
    const store = new MemoryKeychain();
    const err = await catchError(writeEntry(store, "mcp:big", { blob: "x".repeat(MAX_ENTRY_BYTES) }));
    expect(err?.message).toContain("too large");
    expect(store.data.size).toBe(0);
  });

  test("reads missing, corrupted, or partial piece sets as undefined", async () => {
    const store = new MemoryKeychain();
    await writeEntry(store, "mcp:part", { blob: "z".repeat(6_000) });
    expect(await readEntry(store, "mcp:part")).toEqual({ blob: "z".repeat(6_000) });

    const pieceKey = [...store.data.keys()].find((k) => k.includes(":p:") && k.endsWith(":1"))!;
    const savedPiece = store.data.get(pieceKey)!;
    // Corrupt one piece -> checksum fails -> logged out.
    store.data.set(pieceKey, "y" + savedPiece.slice(1));
    expect(await readEntry(store, "mcp:part")).toBeUndefined();

    // Missing one piece -> logged out.
    store.data.delete(pieceKey);
    expect(await readEntry(store, "mcp:part")).toBeUndefined();

    // Restore piece -> readable again.
    store.data.set(pieceKey, savedPiece);
    expect(await readEntry(store, "mcp:part")).toEqual({ blob: "z".repeat(6_000) });
  });

  test("crash mid-write keeps previous complete entry and cleans partial pieces", async () => {
    const store = new MemoryKeychain();
    const first = { step: 1, blob: "1".repeat(5_000) };
    await writeEntry(store, "mcp:swap", first);

    // Fail on the 3rd write of the new generation (1=next, 2=p0, 3=p1 fails).
    store.writeCount = 0;
    store.failAtWrite = 3;
    const second = { step: 2, blob: "2".repeat(5_000) };
    const err = await catchError(writeEntry(store, "mcp:swap", second));
    expect(err?.message).toBe("simulated crash");

    store.failAtWrite = null;
    expect(await readEntry<typeof first>(store, "mcp:swap")).toEqual(first);
  });

  test("delete removes index, active pieces, and tracked leftover pieces", async () => {
    const store = new MemoryKeychain();
    await writeEntry(store, "mcp:del", { blob: "1".repeat(5_000) });
    // Simulate a leftover pending generation.
    store.data.set("mcp:del:next", JSON.stringify({ g: "abcdef0123456789", n: 2 }));
    store.data.set("mcp:del:p:abcdef0123456789:0", "orphan-0");
    store.data.set("mcp:del:p:abcdef0123456789:1", "orphan-1");

    await deleteEntry(store, "mcp:del");
    expect(store.data.size).toBe(0);
  });

  test("replacing entry deletes old generation pieces", async () => {
    const store = new MemoryKeychain();
    await writeEntry(store, "mcp:gen", { v: "a".repeat(5_000) });
    const oldIndex = JSON.parse(store.data.get("mcp:gen")!) as { g: string };
    await writeEntry(store, "mcp:gen", { v: "b".repeat(5_000) });
    const newIndex = JSON.parse(store.data.get("mcp:gen")!) as { g: string };
    expect(newIndex.g).not.toBe(oldIndex.g);
    const oldKeys = [...store.data.keys()].filter((k) => k.includes(`:p:${oldIndex.g}:`));
    expect(oldKeys).toEqual([]);
  });

  test("readEntry retries when another writer replaces the entry mid-read", async () => {
    const store = new MemoryKeychain();
    const first = { step: 1, blob: "1".repeat(5_000) };
    const second = { step: 2, blob: "2".repeat(5_000) };
    await writeEntry(store, "mcp:race", first);
    const oldIndex = JSON.parse(store.data.get("mcp:race")!) as { g: string };
    const oldPiece1 = `mcp:race:p:${oldIndex.g}:1`;

    let swapped = false;
    const racingStore: KeychainStore = {
      async get(name: string) {
        if (!swapped && name === oldPiece1) {
          swapped = true;
          // Another process finishes replacing the entry and deletes the old piece.
          await writeEntry(store, "mcp:race", second);
          return null;
        }
        return store.get(name);
      },
      set: (name, value) => store.set(name, value),
      delete: (name) => store.delete(name),
    };

    expect(await readEntry<typeof second>(racingStore, "mcp:race")).toEqual(second);
    expect(swapped).toBe(true);
  });
});

describe("loginIdentityKey", () => {
  test("separates user, project, and local servers with same name and address", () => {
    const dir = mkdtempSync(join(tmpdir(), "koichi-login-id-"));
    try {
      const addr = "https://mcp.example.com/api";
      const userKey = loginIdentityKey({ server: "docs", address: addr, layer: "user" });
      const projKey = loginIdentityKey({ server: "docs", address: addr, layer: "project", projectRoot: dir });
      const localKey = loginIdentityKey({ server: "docs", address: addr, layer: "local", projectRoot: dir });
      const otherAddr = loginIdentityKey({ server: "docs", address: "https://mcp.example.com/other", layer: "user" });
      const otherName = loginIdentityKey({ server: "wiki", address: addr, layer: "user" });

      expect(new Set([userKey, projKey, localKey, otherAddr, otherName]).size).toBe(5);
      expect(keyEntryName(userKey)).not.toContain("example.com");
      expect(keyEntryName(userKey)).not.toContain("docs");
      expect(issuerEntryName(userKey, issuerKeyHash("https://auth.example.com"))).not.toContain("auth.example.com");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves project symlink to same real path identity", () => {
    const base = mkdtempSync(join(tmpdir(), "koichi-login-real-"));
    const real = join(base, "real");
    const link = join(base, "link");
    try {
      mkdirSync(real);
      let linked = false;
      try {
        symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
        linked = true;
      } catch {}
      const k1 = loginIdentityKey({ server: "docs", address: "https://mcp.example.com/", layer: "project", projectRoot: realpathSync.native(real) });
      if (linked) {
        const k2 = loginIdentityKey({ server: "docs", address: "https://mcp.example.com/", layer: "project", projectRoot: link });
        expect(k2).toBe(k1);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("refuses project layer without projectRoot", () => {
    expect(() =>
      loginIdentityKey({ server: "docs", address: "https://mcp.example.com/", layer: "project" }),
    ).toThrow("missing its project folder");
  });
});
