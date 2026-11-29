import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import type { CheckOptions } from "../src/gateway/chain-types.ts";
import { ensureScratchDir } from "../src/daemon/sessions/scratch.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-policy-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const other = join(base, "other");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(other, { recursive: true });
  const scratch = ensureScratchDir("sess-1", base);
  const db = openLog(":memory:");
  startRun(db, "r");
  const registry = defaultRegistry();
  return { base, root, stateDir, other, scratch, db, registry };
}

function sessionOpts(
  root: string,
  scratch: string,
  other: string,
  db: ReturnType<typeof openLog>,
  registry: ReturnType<typeof defaultRegistry>,
  mode: "build" | "plan" = "build",
): CheckOptions {
  return {
    mode,
    projectRoot: root,
    outsideRootPolicy: { allowedRoots: [scratch, other], projectRoots: [scratch] },
    db,
    runId: "r",
    registry,
  };
}

describe("scratch gateway policy", () => {
  test("write_file into scratch is allowed in build mode without an ask", () => {
    const { root, other, scratch, db, registry } = setup();
    try {
      const v = check("write_file", { path: join(scratch, "probe.txt"), content: "hi" }, sessionOpts(root, scratch, other, db, registry));
      expect(v.verdict).toBe("allow");
      expect(v.abs).toBe(join(scratch, "probe.txt"));
    } finally {
      db.close();
    }
  });

  test("read_file inside scratch is allowed in build mode", () => {
    const { root, other, scratch, db, registry } = setup();
    try {
      writeFileSync(join(scratch, "note.txt"), "hello");
      const v = check("read_file", { path: join(scratch, "note.txt") }, sessionOpts(root, scratch, other, db, registry));
      expect(v.verdict).toBe("allow");
    } finally {
      db.close();
    }
  });

  test("a write to another outside folder still asks", () => {
    const { root, other, scratch, db, registry } = setup();
    try {
      const v = check("write_file", { path: join(other, "probe.txt"), content: "hi" }, sessionOpts(root, scratch, other, db, registry));
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("outside_root");
    } finally {
      db.close();
    }
  });

  test("a read of another outside file still asks", () => {
    const { root, other, scratch, db, registry } = setup();
    try {
      writeFileSync(join(other, "secret.txt"), "nope");
      const v = check("read_file", { path: join(other, "secret.txt") }, sessionOpts(root, scratch, other, db, registry));
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("outside_root");
    } finally {
      db.close();
    }
  });

  test("plan mode still refuses a scratch write", () => {
    const { root, other, scratch, db, registry } = setup();
    try {
      const v = check(
        "write_file",
        { path: join(scratch, "probe.txt"), content: "hi" },
        sessionOpts(root, scratch, other, db, registry, "plan"),
      );
      expect(v.verdict).toBe("deny");
    } finally {
      db.close();
    }
  });

  test("kernel denies for state dir and system paths are unchanged", () => {
    const { root, other, stateDir, scratch, db, registry } = setup();
    try {
      const opts = { ...sessionOpts(root, scratch, other, db, registry), stateDir };
      const stateWrite = check("write_file", { path: join(stateDir, "x.txt"), content: "hi" }, opts);
      expect(stateWrite.verdict).toBe("deny");
      const critical = process.platform === "win32" ? "C:\\Windows\\Temp\\koichi-x.txt" : "/etc/koichi-x";
      const criticalWrite = check("write_file", { path: critical, content: "hi" }, opts);
      expect(criticalWrite.verdict).toBe("deny");
    } finally {
      db.close();
    }
  });
});
