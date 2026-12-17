import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { check, getAlwaysAllow, setAlwaysAllow } from "../src/gateway/gateway.ts";
import { argHash, recordAlwaysAllowGrant, recordGrant, revokeGrant, runAlwaysAllow } from "../src/gateway/grants.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { executeVerifyNode } from "../src/graph/verifier.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-aagrant-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root);
  mkdirSync(ext);
  writeFileSync(join(ext, "in.txt"), "hello");
  return { base, root, ext, stateDir: join(base, "state") };
}

const version = defaultRegistry().version;

describe("always-allow as a run grant", () => {
  test("the grant allows outside-root reads and writes like the old flag", () => {
    const { root, ext } = setup();
    const db = openLog(":memory:");
    startRun(db, "r");
    const opts = { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, db, runId: "r", registry: defaultRegistry() };
    expect(check("read_file", { path: join(ext, "in.txt") }, opts).verdict).toBe("ask");
    expect(check("write_file", { path: join(ext, "out.txt"), content: "x" }, opts).verdict).toBe("ask");
    recordAlwaysAllowGrant(db, "r", version);
    expect(check("read_file", { path: join(ext, "in.txt") }, opts).verdict).toBe("allow");
    expect(check("write_file", { path: join(ext, "out.txt"), content: "x" }, opts).verdict).toBe("allow");
    expect(getAlwaysAllow(db, "r")).toBe(false);
    db.close();
  });

  test("runAlwaysAllow reads the old flag and the grant, and nothing else", () => {
    const db = openLog(":memory:");
    for (const id of ["old", "grant", "other", "once", "revoked", "plain"]) startRun(db, id);
    setAlwaysAllow(db, "old", true, "user");
    recordAlwaysAllowGrant(db, "grant", version);
    recordAlwaysAllowGrant(db, "other", "other-registry");
    recordGrant(db, "once", { scope: "once", tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", {}), taint: false, registryVersion: version }, "user");
    const ev = recordAlwaysAllowGrant(db, "revoked", version);
    revokeGrant(db, "revoked", ev.id, "user");
    recordGrant(db, "plain", { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: version }, "user");
    expect(["old", "grant", "other", "once", "revoked", "plain"].map((id) => runAlwaysAllow(db, id, version))).toEqual([true, true, false, false, false, false]);
    db.close();
  });

  test("the verifier honours the grant for outside-root reads", async () => {
    const { root, ext } = setup();
    const db = openLog(":memory:");
    startRun(db, "r");
    const run = () =>
      executeVerifyNode({ registry: defaultRegistry(),
        db,
        runId: "r",
        nodeId: "v",
        projectRoot: root,
        allowedRoots: [root, ext],
        spec: { verifierKind: "file_hash", path: join(ext, "in.txt"), expectedSha256: sha256Hex(Buffer.from("hello")) },
      });
    expect((await run()).passed).toBe(false);
    recordAlwaysAllowGrant(db, "r", version);
    expect((await run()).passed).toBe(true);
    db.close();
  });

  test("runGraph with alwaysAllow records one run grant and no policy event", async () => {
    const { root, ext, stateDir } = setup();
    const db = openLog(":memory:");
    const target = join(ext, "out.txt");
    const out = await runGraph(db, "g", buildDirectGraph({ id: "aa", version: "1.0.0", tool: "write_file", args: { path: target, content: "ok" } }), {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      alwaysAllow: true,
      stateDir,
    });
    expect(out.status).toBe("succeeded");
    expect(readFileSync(target, "utf8")).toBe("ok");
    const events = readRun(db, "g");
    const grants = events.filter((e) => e.kind === "grant.recorded").map((e) => [e.actor, JSON.parse(e.payload).scope, JSON.parse(e.payload).grantKey]);
    expect(grants).toEqual([["user", "run", "always_allow"]]);
    expect(events.some((e) => e.kind === "policy.always_allow_changed")).toBe(false);
    db.close();
  });
});
