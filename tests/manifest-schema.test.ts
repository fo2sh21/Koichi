import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, ClientRpcError } from "../src/client/index.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { openLog } from "../src/core/event-log.ts";
import { parseManifest } from "../src/graph/manifest-schema.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { scripted } from "./scripted-provider.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const INFO = { name: "test", version: "0", kind: "human" } as const;

describe("parseManifest", () => {
  test("a valid manifest parses", () => {
    const manifest = buildDirectGraph({ id: "schema-ok", tool: "read_file", args: { path: "f.txt" } });
    expect(parseManifest(manifest).id).toBe("schema-ok");
  });

  test("manifestVersion 1 is accepted", () => {
    const manifest = { ...buildDirectGraph({ id: "schema-v1", tool: "read_file", args: { path: "f.txt" } }), manifestVersion: 1 as const };
    expect(parseManifest(manifest).manifestVersion).toBe(1);
  });

  test("an unknown top-level key is rejected", () => {
    const manifest = { ...buildDirectGraph({ id: "schema-key", tool: "read_file", args: { path: "f.txt" } }), bogusKey: true };
    expect(() => parseManifest(manifest)).toThrow();
  });

  test("a missing entryNodeId is rejected", () => {
    const { entryNodeId: _dropped, ...manifest } = buildDirectGraph({ id: "schema-noentry", tool: "read_file", args: { path: "f.txt" } });
    expect(() => parseManifest(manifest)).toThrow();
  });

  test("a manifestVersion above 1 is rejected with the supported-version message", () => {
    const manifest = { ...buildDirectGraph({ id: "schema-v2", tool: "read_file", args: { path: "f.txt" } }), manifestVersion: 2 };
    expect(() => parseManifest(manifest)).toThrow("manifest version 2 is newer than this daemon supports (1)");
  });

  test("a non-object manifest is rejected", () => {
    expect(() => parseManifest(null)).toThrow();
    expect(() => parseManifest("manifest")).toThrow();
    expect(() => parseManifest([{ id: "x" }])).toThrow();
  });
});

describe("runs.start manifest check", () => {
  test("a bad manifest returns invalid_params", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-manifest-schema-"));
    tmpRoots.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "f.txt"), "file-bytes");
    const db = openLog(":memory:");
    const daemon: Daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => scripted([]), pollMs: 10 });
    const client = await connectLocal({ stateDir }, INFO);
    try {
      const bad = { ...buildDirectGraph({ id: "schema-bad", tool: "read_file", args: { path: "f.txt" } }), bogusKey: true };
      const err = await client.request("runs.start", { manifest: bad, mode: "build", projectRoot: root }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ClientRpcError);
      expect((err as ClientRpcError).code).toBe(ERROR_CODES.invalid_params);
    } finally {
      try {
        await client.close();
      } catch {}
      await daemon.close();
      db.close();
    }
  });
});

test("manifestVersion below 1 is rejected", () => {
  expect(() => parseManifest({ id: "m", version: "1", manifestVersion: 0, entryNodeId: "a", nodes: [], edges: [] })).toThrow(/manifestVersion/);
});
