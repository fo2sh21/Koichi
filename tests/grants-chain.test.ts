import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { rebuildRunProjections, verifyProjections } from "../src/core/projections.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { check } from "../src/gateway/chain.ts";
import { argHash, recordDenial, recordGrant, revokeGrant } from "../src/gateway/grants.ts";
import type { Classification, ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-grantschain-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, "r");
  return { root, ext, db };
}

function outsideWriteArgs(ext: string, content: string) {
  return { path: join(ext, "note.txt"), content };
}

const outsideOpts = (root: string, ext: string, db: Database) => ({
  mode: "build" as const,
  projectRoot: root,
  outsideRootPolicy: { allowedRoots: [ext] },
  db,
  runId: "r",
  registry: defaultRegistry(),
});

let stubSeq = 0;
function stubDef(partial: Partial<ToolDef> & { name: string }): ToolDef {
  stubSeq += 1;
  return {
    description: `grants stub ${stubSeq}`,
    inputSchema: z.strictObject({}),
    schemaVersion: 1,
    tier: "read",
    validate: () => null,
    run: () => "stub-output",
    ...partial,
  };
}

const baseClassification: Classification = {
  effectClass: "file_write",
  readOnly: false,
  grantKey: "stub-key",
  outsideWrite: false,
  runsProjectCode: false,
};

describe("grant chain: outside-root matching", () => {
  test("a bare run grant still asks for an outside-root write and stamps no grantEventId", () => {
    const { root, ext, db } = setup("run-grant");
    try {
      const args = outsideWriteArgs(ext, "hello");
      expect(check("write_file", args, outsideOpts(root, ext, db)).verdict).toBe("ask");
      const ev = recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      const verdict = check("write_file", args, outsideOpts(root, ext, db));
      expect(verdict.verdict).toBe("ask");
      expect(verdict.reason).toBe(`outside-root write requires approval: ${args.path} is outside the project root`);
      expect(verdict.grantEventId).toBeUndefined();
      expect(verdict.classification?.outsideWrite).toBe(true);
      expect(typeof ev.id).toBe("number");
    } finally {
      db.close();
    }
  });

  test("a revoked grant and a grant recorded under another registry version do not match", () => {
    const { root, ext, db } = setup("revoked-version");
    try {
      const args = outsideWriteArgs(ext, "hello");
      const ev = recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      revokeGrant(db, "r", ev.id, "user");
      expect(check("write_file", args, outsideOpts(root, ext, db)).verdict).toBe("ask");
      recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: "other-registry" },
        "user",
      );
      expect(check("write_file", args, outsideOpts(root, ext, db)).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("a once grant matches the same arguments only and is spent by tool.approved", () => {
    const { root, ext, db } = setup("once-spent");
    try {
      const same = outsideWriteArgs(ext, "hello");
      const other = outsideWriteArgs(ext, "different");
      const ev = recordGrant(
        db,
        "r",
        { scope: "once", tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", same), taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      const first = check("write_file", same, outsideOpts(root, ext, db));
      expect(first.verdict).toBe("allow");
      expect(first.grantEventId).toBe(ev.id);
      expect(check("write_file", other, outsideOpts(root, ext, db)).verdict).toBe("ask");
      appendEvent(db, "r", "tool.approved", { grantEventId: ev.id }, { actor: "kernel" });
      expect(check("write_file", same, outsideOpts(root, ext, db)).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("a run grant still matches after a tool.approved that spends nothing", () => {
    const { root, ext, db } = setup("run-reuse");
    try {
      const args = outsideWriteArgs(ext, "hello");
      const ev = recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", args), taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      expect(check("write_file", args, outsideOpts(root, ext, db)).verdict).toBe("allow");
      appendEvent(db, "r", "tool.approved", { grantEventId: ev.id }, { actor: "kernel" });
      const again = check("write_file", args, outsideOpts(root, ext, db));
      expect(again.verdict).toBe("allow");
      expect(again.grantEventId).toBe(ev.id);
    } finally {
      db.close();
    }
  });

  test("a denied hash denies the same call even with a matching grant, but not different arguments", () => {
    const { root, ext, db } = setup("denied-hash");
    try {
      const denied = { path: join(root, "note.txt"), content: "hello" };
      const fresh = { path: join(root, "other.txt"), content: "other" };
      recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", denied), registryVersion: defaultRegistry().version },
        "user",
      );
      const verdict = check("write_file", denied, outsideOpts(root, ext, db));
      expect(verdict.verdict).toBe("deny");
      expect(verdict.reason).toBe("denied earlier in this run with the same arguments");
      expect(check("write_file", fresh, outsideOpts(root, ext, db)).verdict).toBe("allow");
    } finally {
      db.close();
    }
  });

  test("a classification with outsideWrite is answered only by an exact-argument grant", () => {
    const { root, ext, db } = setup("outside-write");
    try {
      const tool = stubDef({
        name: "owrite",
        tier: "write",
        effectClass: "file_write",
        paths: ["path"],
        inputSchema: z.strictObject({ path: z.string() }),
        classify: () => ({ ...baseClassification, grantKey: "owrite-key", outsideWrite: true }),
        classifyRange: ["file_write"],
      });
      const registry = createRegistry([tool]);
      const args = { path: join(ext, "note.txt") };
      const opts = { ...outsideOpts(root, ext, db), registry };
      expect(check("owrite", args, opts).verdict).toBe("ask");
      recordGrant(db, "r", { scope: "run", tool: "owrite", grantKey: "owrite-key", taint: false, registryVersion: registry.version }, "user");
      expect(check("owrite", args, opts).verdict).toBe("ask");
      recordGrant(db, "r", { scope: "once", tool: "owrite", grantKey: "owrite-key", argHash: argHash("owrite", args), taint: false, registryVersion: registry.version }, "user");
      const verdict = check("owrite", args, opts);
      expect(verdict.verdict).toBe("allow");
      expect(typeof verdict.grantEventId).toBe("number");
    } finally {
      db.close();
    }
  });

  test("a classification with runsProjectCode is answered only by a tainted grant", () => {
    const { root, ext, db } = setup("taint");
    try {
      const tool = stubDef({
        name: "coderun",
        tier: "write",
        effectClass: "file_write",
        paths: ["path"],
        inputSchema: z.strictObject({ path: z.string() }),
        classify: () => ({ ...baseClassification, grantKey: "coderun-key", runsProjectCode: true }),
        classifyRange: ["file_write"],
      });
      const registry = createRegistry([tool]);
      const args = { path: join(ext, "note.txt") };
      const opts = { ...outsideOpts(root, ext, db), registry };
      recordGrant(db, "r", { scope: "run", tool: "coderun", grantKey: "coderun-key", argHash: argHash("coderun", args), taint: false, registryVersion: registry.version }, "user");
      expect(check("coderun", args, opts).verdict).toBe("ask");
      recordGrant(db, "r", { scope: "run", tool: "coderun", grantKey: "coderun-key", argHash: argHash("coderun", args), taint: true, registryVersion: registry.version }, "user");
      expect(check("coderun", args, opts).verdict).toBe("allow");
    } finally {
      db.close();
    }
  });

  test("a matching grant never answers the plan-mode deny", () => {
    const { root, ext, db } = setup("plan-mode");
    try {
      const args = outsideWriteArgs(ext, "hello");
      recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      const verdict = check("write_file", args, { ...outsideOpts(root, ext, db), mode: "plan" });
      expect(verdict.verdict).toBe("deny");
      expect(verdict.grantEventId).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("a matching grant never answers the always-ask class ask", () => {
    const { root, ext, db } = setup("always-ask");
    try {
      const tool = stubDef({
        name: "weird",
        tier: "write",
        effectClass: "persistent_effect",
        inputSchema: z.strictObject({ path: z.string() }),
        paths: ["path"],
      });
      const registry = createRegistry([tool]);
      const args = { path: join(root, "in.txt") };
      const opts = { ...outsideOpts(root, ext, db), registry };
      recordGrant(db, "r", { scope: "run", tool: "weird", grantKey: "weird", taint: true, registryVersion: registry.version }, "user");
      const verdict = check("weird", args, opts);
      expect(verdict.verdict).toBe("ask");
      expect(verdict.askScope).toBe("always_ask_class");
      expect(verdict.grantEventId).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("a matching grant never answers the irreversible ask", () => {
    const { root, ext, db } = setup("irreversible");
    try {
      const tool = stubDef({
        name: "burn",
        tier: "write",
        effectClass: "file_write",
        reversibility: "irreversible",
        inputSchema: z.strictObject({ path: z.string() }),
        paths: ["path"],
      });
      const registry = createRegistry([tool]);
      const args = { path: join(root, "in.txt") };
      const opts = { ...outsideOpts(root, ext, db), registry };
      recordGrant(db, "r", { scope: "run", tool: "burn", grantKey: "burn", taint: true, registryVersion: registry.version }, "user");
      const verdict = check("burn", args, opts);
      expect(verdict.verdict).toBe("ask");
      expect(verdict.askScope).toBe("irreversible");
      expect(verdict.grantEventId).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("a matching grant never answers the plan-envelope amendment ask", () => {
    const { root, ext, db } = setup("amendment");
    try {
      const args = outsideWriteArgs(ext, "hello");
      recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      const verdict = check("write_file", args, {
        ...outsideOpts(root, ext, db),
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
      });
      expect(verdict.verdict).toBe("ask");
      expect(verdict.askScope).toBe("amendment");
      expect(verdict.grantEventId).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("matching still holds after a projection rebuild", () => {
    const { root, ext, db } = setup("rebuild");
    try {
      const args = outsideWriteArgs(ext, "hello");
      recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", args), taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      rebuildRunProjections(db, "r");
      expect(verifyProjections(db, "r").ok).toBe(true);
      const verdict = check("write_file", args, outsideOpts(root, ext, db));
      expect(verdict.verdict).toBe("allow");
      expect(typeof verdict.grantEventId).toBe("number");
    } finally {
      db.close();
    }
  });
});
