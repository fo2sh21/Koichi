import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { listGrants } from "../src/gateway/grants.ts";
import { argHash, recordGrant } from "../src/gateway/grants.ts";
import { check } from "../src/gateway/chain.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-rt3gw-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, "r");
  return { root, ext, db };
}

const outsideOpts = (root: string, ext: string, db: Database) => ({
  mode: "build" as const,
  projectRoot: root,
  outsideRootPolicy: { allowedRoots: [ext] },
  db,
  runId: "r",
  registry: defaultRegistry(),
});

describe("rt3-gw: a once grant held at Phase 1 is spent even when the call is skipped", () => {
  test("skip_after_failure spends the once grant: retry asks again", () => {
    const { root, ext, db } = setup("once-skip");
    try {
      const args = { path: join(ext, "note.txt"), content: "hello" };
      const ev = recordGrant(
        db,
        "r",
        {
          scope: "once",
          tool: "write_file",
          grantKey: "write_file",
          argHash: argHash("write_file", args),
          taint: false,
          registryVersion: defaultRegistry().version,
        },
        "user",
      );
      // Phase 1: the granted call is allowed, stamped with the grant.
      const first = check("write_file", args, outsideOpts(root, ext, db));
      expect(first.verdict).toBe("allow");
      expect(first.grantEventId).toBe(ev.id);

      // The real skip path (src/graph/engine/batch.ts logSkippedCall, lines
      // 98-143) writes exactly these two events and no tool.approved, so the
      // once grant's used flag is never set.
      const propEv = appendEvent(
        db,
        "r",
        "tool.proposed",
        { nodeId: "n1", tool: "write_file", args },
        { actor: "model" },
      );
      appendEvent(
        db,
        "r",
        "tool.result",
        { nodeId: "n1", proposalId: propEv.id, tool: "write_file", ok: false, reason: "skipped_after_failure" },
        { parentId: propEv.id, actor: "kernel" },
      );
      expect(listGrants(db, "r").find((g) => g.eventId === ev.id)).toMatchObject({ used: false });

      // SAFE (doc37 §23.4: "Any Phase 1 approval they held is spent, so a retry
      // asks again"): the retry must ask. Vulnerable code still allows.
      expect(check("write_file", args, outsideOpts(root, ext, db)).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("control: tool.approved spends the once grant", () => {
    const { root, ext, db } = setup("once-spent");
    try {
      const args = { path: join(ext, "note.txt"), content: "hello" };
      const ev = recordGrant(
        db,
        "r",
        {
          scope: "once",
          tool: "write_file",
          grantKey: "write_file",
          argHash: argHash("write_file", args),
          taint: false,
          registryVersion: defaultRegistry().version,
        },
        "user",
      );
      expect(check("write_file", args, outsideOpts(root, ext, db)).verdict).toBe("allow");
      appendEvent(db, "r", "tool.approved", { grantEventId: ev.id }, { actor: "kernel" });
      expect(check("write_file", args, outsideOpts(root, ext, db)).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });
});
