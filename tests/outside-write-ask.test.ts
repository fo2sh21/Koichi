import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { isHumanOnlyAsk } from "../src/daemon/sessions/provenance.ts";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-outside-write-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const suffix = process.platform === "win32" ? ".exe" : "";
  writeFileSync(join(bin, `cp${suffix}`), "stub");
  writeFileSync(join(root, "a.txt"), "inside");
  const db = openLog(":memory:");
  startRun(db, "r");
  return { root, ext, bin, db, registry: defaultRegistry() };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

describe("outside-root writes ask instead of being refused", () => {
  test("write_file outside the root asks in build mode", () => {
    const { root, ext, db, registry } = setup();
    try {
      const v = check("write_file", { path: join(ext, "b.txt"), content: "x" }, { mode: "build", projectRoot: root, db, runId: "r", registry });
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("outside_root");
      expect(v.reason).toContain("is outside the project root");
      expect(v.reason).toContain(join(ext, "b.txt"));
    } finally {
      db.close();
    }
  });

  test("edit_file, move_path and delete_path outside the root ask in build mode", () => {
    const { root, ext, db, registry } = setup();
    try {
      const opts = { mode: "build" as const, projectRoot: root, db, runId: "r", registry };
      writeFileSync(join(ext, "e.txt"), "old");
      writeFileSync(join(root, "m.txt"), "move me");
      writeFileSync(join(ext, "d.txt"), "delete me");
      for (const [tool, args] of [
        ["edit_file", { path: join(ext, "e.txt"), old_string: "old", new_string: "new" }],
        ["move_path", { from: "m.txt", to: join(ext, "m.txt") }],
        ["delete_path", { path: join(ext, "d.txt") }],
      ] as const) {
        const v = check(tool, args, opts);
        expect([tool, v.verdict]).toEqual([tool, "ask"]);
        expect(v.askScope).toBe("outside_root");
      }
    } finally {
      db.close();
    }
  });

  test("an outside-root write ask is human-only, so an agent client cannot approve it", () => {
    expect(isHumanOnlyAsk({ askId: "a", argHash: "h", proposalEventId: 1, kind: "tool", askScope: "outside_root" })).toBe(true);
    expect(
      isHumanOnlyAsk({ askId: "a", argHash: "h", proposalEventId: 1, kind: "amendment", askScope: "amendment", tool: "write_file", outsideRoot: true }),
    ).toBe(true);
    expect(
      isHumanOnlyAsk({ askId: "a", argHash: "h", proposalEventId: 1, kind: "amendment", askScope: "amendment", tool: "run_cmd", outsideRoot: true }),
    ).toBe(true);
    expect(
      isHumanOnlyAsk({ askId: "a", argHash: "h", proposalEventId: 1, kind: "amendment", askScope: "amendment", tool: "write_file", outsideRoot: false }),
    ).toBe(false);
  });

  test("a human approval allows the write and the tool executes against the carried root", () => {
    const { root, ext, db, registry } = setup();
    try {
      const v = check("write_file", { path: join(ext, "b.txt"), content: "x" }, {
        mode: "build",
        projectRoot: root,
        db,
        runId: "r",
        registry,
        humanApprovalId: "ap1",
      });
      expect(v.verdict).toBe("allow");
      expect(v.autoRoot).toBe(ext);
      const out = writeFileTool.run({ path: join(ext, "b.txt"), content: "x" }, {
        projectRoot: root,
        allowedRoots: v.autoRoot ? [v.autoRoot] : [],
      }) as { postSize: number };
      expect(out.postSize).toBe(1);
      expect(readFileSync(join(ext, "b.txt"), "utf8")).toBe("x");
    } finally {
      db.close();
    }
  });

  test("plan mode still denies outside writes", () => {
    const { root, ext, db, registry } = setup();
    try {
      const v = check("write_file", { path: join(ext, "b.txt"), content: "x" }, { mode: "plan", projectRoot: root, db, runId: "r", registry });
      expect(v.verdict).toBe("deny");
    } finally {
      db.close();
    }
  });

  test("a keystore route with an outside cwd stays denied", () => {
    const { root, ext, bin, db, registry } = setup();
    try {
      const v = withPath(bin, () =>
        check("run_cmd", { command: "secret-tool lookup a b", cwd: ext }, { mode: "build", projectRoot: root, db, runId: "r", registry }));
      expect(v.verdict).toBe("deny");
      expect(v.reason).toContain("keystore");
    } finally {
      db.close();
    }
  });

  test("run_cmd `cp a ../x` writing outside the root asks", () => {
    const { root, bin, db, registry } = setup();
    try {
      const v = withPath(bin, () =>
        check("run_cmd", { command: "cp a.txt ../x/b.txt" }, { mode: "build", projectRoot: root, db, runId: "r", registry }));
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("outside_root");
      expect(v.reason).toContain("outside the project root");
    } finally {
      db.close();
    }
  });
});
