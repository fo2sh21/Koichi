import { catalogExecOpts } from "../src/tools/code-graph-registry.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { APP_DIR } from "../src/core/app-name.ts";
import { approvePolicy } from "../src/gateway/policy.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { formatPermissions, resolveSessionPermissions, runPermissions } from "../src/daemon/sessions/permissions-view.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function withUserConfig(path: string, fn: () => void): void {
  const prev = process.env[USER_CONFIG_ENV];
  process.env[USER_CONFIG_ENV] = path;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env[USER_CONFIG_ENV];
    else process.env[USER_CONFIG_ENV] = prev;
  }
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), "lma-permview-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db: Database = openLog(":memory:");
  const store = new SessionStore(db);
  const deps = { db, sessions: store, fanout: {}, stateDir, catalog: defaultCatalog() } as unknown as SessionDeps;
  return { base, root, stateDir, db, deps, store };
}

describe("formatPermissions", () => {
  test("the default view prints only the session mode row with sources", () => {
    const merged = mergePermissions(DEFAULT_TABLE, { build: { network: "deny" } }, undefined);
    const out = formatPermissions(merged, "build", "project policy none", false);
    expect(out).toContain("session mode: build");
    expect(out).toContain("*build:");
    expect(out).not.toContain(" plan:");
    expect(out).toContain("network=deny (global)");
    expect(out).toContain("readProject=allow");
  });

  test("all=true prints every mode", () => {
    const merged = mergePermissions(DEFAULT_TABLE, undefined, undefined);
    const out = formatPermissions(merged, "plan", "project policy none", true);
    expect(out).toContain("*plan:");
    expect(out).toContain(" build:");
    expect(out).toContain(" smart:");
    expect(out).toContain(" auto:");
  });
});

describe("resolveSessionPermissions", () => {
  test("an approved project policy layer wins over the global layer", () => {
    const ctx = setup();
    try {
      const userFile = join(ctx.base, "config.json");
      writeFileSync(
        userFile,
        JSON.stringify({ providers: { fake: { apiKey: "test", baseUrl: "https://example.invalid" } }, permissions: { build: { network: "allow" } } }),
      );
      mkdirSync(join(ctx.root, APP_DIR), { recursive: true });
      writeFileSync(
        join(ctx.root, APP_DIR, "policy.json"),
        JSON.stringify({ version: 1, grants: [], permissions: { build: { network: "deny" } } }),
      );
      approvePolicy(ctx.stateDir, ctx.root, catalogExecOpts(defaultCatalog(), effectiveCodeGraph(undefined, undefined)).registry.version);
      const rec = ctx.store.create({ projectRoot: ctx.root, mode: "build", model: "fake" });
      withUserConfig(userFile, () => {
        const { merged, policyNote } = resolveSessionPermissions(ctx.deps, rec.sessionId);
        expect(merged.table.build.network).toBe("deny");
        expect(merged.source.build.network).toBe("project");
        expect(policyNote).toContain("approved");
      });
    } finally {
      ctx.db.close();
    }
  });
  test("merges the global user layer when no project policy exists", () => {
    const ctx = setup();
    try {
      const userFile = join(ctx.base, "config.json");
      writeFileSync(
        userFile,
        JSON.stringify({ providers: { fake: { apiKey: "test", baseUrl: "https://example.invalid" } }, permissions: { build: { network: "deny" } } }),
      );
      mkdirSync(join(ctx.root, ".koichi"), { recursive: true });
      const rec = ctx.store.create({ projectRoot: ctx.root, mode: "build", model: "fake" });
      withUserConfig(userFile, () => {
        const { merged, policyNote } = resolveSessionPermissions(ctx.deps, rec.sessionId);
        expect(merged.table.build.network).toBe("deny");
        expect(merged.source.build.network).toBe("global");
        expect(policyNote).toContain("none");
        expect(policyNote).toContain(join(ctx.root, ".koichi", "policy.json"));
        expect(policyNote).toContain(userFile);
        const text = runPermissions(ctx.deps, rec.sessionId, false);
        expect(text).toContain("network=deny (global)");
        const every = runPermissions(ctx.deps, rec.sessionId, true);
        expect(every).toContain(" plan:");
        expect(every).toContain(" auto:");
      });
    } finally {
      ctx.db.close();
    }
  });
});
