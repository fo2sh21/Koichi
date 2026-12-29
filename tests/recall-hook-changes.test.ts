import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { appendHookChanged, HOOK_CHANGED_MAX_FILES } from "../src/core/store/hook-changes.ts";
import { fileFromEvents } from "../src/context/recall/file-from-events.ts";
import { contextFileTool } from "../src/tools/context-file.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lma-recall-hc-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, rootReal: realpathSync(root), stateDir };
}

describe("recall fileFromEvents with hook.changed", () => {
  test("invalidates known text when hook.changed names the file and restores exactness on later full read/write", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "a.ts"), "v1\n");
      const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "base", projectRoot: root, stateDir });
      const p1 = appendEvent(db, "r", "tool.proposed", { tool: "write_file", args: { path: "a.ts", content: "v2\n" } }, { actor: "model" }).id;
      appendEvent(
        db,
        "r",
        "tool.result",
        {
          tool: "write_file",
          proposalId: p1,
          ok: true,
          output: { path: "a.ts", abs: join(rootReal, "a.ts"), postSha256: sha256Hex("v2\n") },
        },
        { actor: "kernel" },
      );
      const hc = appendHookChanged(db, "r", {
        hook: "fmt",
        hash: "h".repeat(64),
        when: "edit",
        projectRoot: rootReal,
        stateDir,
        files: [{ path: "a.ts", postSha256: sha256Hex("v2;\n") }],
      });
      writeFileSync(join(root, "a.ts"), "v2;\n");

      const afterHc = fileFromEvents(readRun(db, "r"), rootReal, "a.ts", hc.seq, { seq: ck.seq, content: "v1\n" }, { stateDir });
      expect(afterHc.exact).toBe(false);
      if (!afterHc.exact) {
        expect(afterHc.content).toBeUndefined();
        expect(afterHc.reason).toContain("hook.changed");
      }

      const out = contextFileTool.run({ path: "a.ts", at: hc.seq }, { projectRoot: root, runId: "r", log: db, stateDir }) as {
        found: boolean;
        exact: boolean;
        note?: string;
      };
      expect(out.found).toBe(true);
      expect(out.exact).toBe(false);
      expect(out.note).toContain("hook.changed");

      const p2 = appendEvent(db, "r", "tool.proposed", { tool: "read_file", args: { path: "a.ts" } }, { actor: "model" }).id;
      const r2 = appendEvent(
        db,
        "r",
        "tool.result",
        {
          tool: "read_file",
          proposalId: p2,
          ok: true,
          output: { path: "a.ts", abs: join(rootReal, "a.ts"), content: "v2;\n", size_at_check: Buffer.byteLength("v2;\n") },
        },
        { actor: "kernel" },
      );
      const afterRead = fileFromEvents(readRun(db, "r"), rootReal, "a.ts", r2.seq, { seq: ck.seq, content: "v1\n" }, { stateDir });
      expect(afterRead).toEqual({ exact: true, content: "v2;\n", from: r2.seq });
    } finally {
      db.close();
    }
  });

  test("loads unscrubbed manifest paths when stateDir is passed and leaves unrelated files exact", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const fakeKey = ["kQ", "7mN2pL9xR4", "zW8"].join("");
      registerLoadedSecret(fakeKey);
      const target = `${fakeKey}.ts`;
      const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "base", projectRoot: root, stateDir });
      const hc = appendHookChanged(db, "r", {
        hook: "fmt",
        hash: "h".repeat(64),
        when: "edit",
        projectRoot: rootReal,
        stateDir,
        files: [{ path: target, postSha256: sha256Hex("formatted\n") }],
      });
      const events = readRun(db, "r");
      const hit = fileFromEvents(events, rootReal, target, hc.seq, { seq: ck.seq, content: "old\n" }, { stateDir });
      expect(hit.exact).toBe(false);

      const miss = fileFromEvents(events, rootReal, "other.ts", hc.seq, { seq: ck.seq, content: "keep\n" }, { stateDir });
      expect(miss).toEqual({ exact: true, content: "keep\n", from: ck.seq });
    } finally {
      db.close();
    }
  });

  test("treats truncated or unusable hook.changed file lists as invalidating known text", () => {
      const { root, rootReal, stateDir } = scratch();
      const db = openLog(":memory:");
      try {
        startRun(db, "r");
        const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "base", projectRoot: root, stateDir });
        const files = Array.from({ length: HOOK_CHANGED_MAX_FILES + 1 }, (_, i) => ({
          path: `f-${i}.ts`,
          postSha256: "a".repeat(64),
        }));
        const trunc = appendHookChanged(db, "r", {
          hook: "big",
          hash: "h".repeat(64),
          when: "settled",
          projectRoot: rootReal,
          stateDir,
          files,
        });
        const r1 = fileFromEvents(readRun(db, "r"), rootReal, "unrelated.ts", trunc.seq, { seq: ck.seq, content: "ok\n" }, { stateDir });
        expect(r1.exact).toBe(false);

        const bad = { id: 99, seq: 99, actor: "kernel", kind: "hook.changed", payload: JSON.stringify({ hook: "fmt", hash: "x", when: "edit", files: "bad" }) };
        const r2 = fileFromEvents([bad], rootReal, "unrelated.ts", 100, { seq: 0, content: "ok\n" });
        expect(r2.exact).toBe(false);

        const nonKernel = { id: 100, seq: 100, actor: "tool", kind: "hook.changed", payload: JSON.stringify({ hook: "fmt", hash: "x", when: "edit", files: [{ path: "a.ts", absHash: "y", postSha256: null }] }) };
        const r3 = fileFromEvents([nonKernel], rootReal, "a.ts", 101, { seq: 0, content: "ok\n" });
        expect(r3).toEqual({ exact: true, content: "ok\n", from: 0 });
      } finally {
        db.close();
      }
  });
});
