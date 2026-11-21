import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { editFileTool } from "../src/tools/edit_file.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-editfile-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir, db: openLog(":memory:") };
}

const write = (root: string, name: string, content: string): string => {
  const abs = join(root, name);
  writeFileSync(abs, content);
  return abs;
};

const runEdit = (root: string, args: unknown) =>
  editFileTool.run(args, { projectRoot: root }) as Promise<{ replacements: number; postSha256: string }>;

describe("edit_file matching", () => {
  test("an exact unique match is replaced", async () => {
    const { root } = setup("exact");
    write(root, "f.txt", "hello world\n");
    const out = await runEdit(root, { path: "f.txt", old_string: "world", new_string: "there" });
    expect(out.replacements).toBe(1);
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("hello there\n");
  });

  test("a CRLF file matches LF old_string and keeps CRLF endings", async () => {
    const { root } = setup("crlf");
    write(root, "f.txt", "line1\r\nline2\r\n");
    await runEdit(root, { path: "f.txt", old_string: "line1\nline2", new_string: "X" });
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("X\r\n");
  });

  test("trailing whitespace per line is ignored when matching", async () => {
    const { root } = setup("trailing-ws");
    write(root, "f.txt", "foo   \nbar\n");
    await runEdit(root, { path: "f.txt", old_string: "foo\nbar", new_string: "BAZ" });
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("BAZ\n");
  });

  test("a non-unique match is refused, replace_all replaces every region", async () => {
    const { root } = setup("nonunique");
    write(root, "f.txt", "x\nx\n");
    await expect(runEdit(root, { path: "f.txt", old_string: "x", new_string: "y" })).rejects.toThrow(
      "old_string matches 2 regions; pass replace_all to replace all",
    );
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("x\nx\n");
    const out = await runEdit(root, { path: "f.txt", old_string: "x", new_string: "y", replace_all: true });
    expect(out.replacements).toBe(2);
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("y\ny\n");
  });

  test("a miss names the closest lines and leaves the file alone", async () => {
    const { root } = setup("miss");
    write(root, "f.txt", "alpha\nbeta\ngamma\ndelta\n");
    await expect(runEdit(root, { path: "f.txt", old_string: "beta\nGAMMA\nend", new_string: "z" })).rejects.toThrow(
      /no match for old_string; closest match at lines 2-4: /,
    );
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("alpha\nbeta\ngamma\ndelta\n");
  });

  test("empty or equal old_string is refused", async () => {
    const { root } = setup("guards");
    write(root, "f.txt", "abc\n");
    await expect(runEdit(root, { path: "f.txt", old_string: "", new_string: "z" })).rejects.toThrow(
      "old_string must be a non-empty string",
    );
    await expect(runEdit(root, { path: "f.txt", old_string: "abc", new_string: "abc" })).rejects.toThrow(
      "old_string and new_string must differ",
    );
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("abc\n");
  });

  test("a missing target is refused", async () => {
    const { root } = setup("missing");
    await expect(runEdit(root, { path: "nope.txt", old_string: "a", new_string: "b" })).rejects.toThrow(
      "path not found: nope.txt",
    );
  });
});

describe("edit_file syntax gate", () => {
  test("an edit that breaks TypeScript is refused and the file is unchanged", async () => {
    const { root } = setup("ts-break");
    write(root, "f.ts", "const x: number = 1;\n");
    await expect(runEdit(root, { path: "f.ts", old_string: "const x: number = 1;", new_string: "const x: number = ;" })).rejects.toThrow(
      "edit would break the syntax of f.ts",
    );
    expect(readFileSync(join(root, "f.ts"), "utf8")).toBe("const x: number = 1;\n");
  });

  test("a clean TypeScript edit and a repair-neutral edit on a broken file both pass", async () => {
    const { root } = setup("ts-ok");
    write(root, "good.ts", "const x: number = 1;\n");
    await runEdit(root, { path: "good.ts", old_string: "const x: number = 1;", new_string: "const x: number = 2;" });
    expect(readFileSync(join(root, "good.ts"), "utf8")).toBe("const x: number = 2;\n");
    write(root, "broken.ts", "const broken = ;\nconst y = 1;\n");
    await runEdit(root, { path: "broken.ts", old_string: "const y = 1;", new_string: "const y = 2;" });
    expect(readFileSync(join(root, "broken.ts"), "utf8")).toBe("const broken = ;\nconst y = 2;\n");
  });

  test("a JSON-breaking edit is refused", async () => {
    const { root } = setup("json-break");
    write(root, "f.json", '{"a": 1}\n');
    await expect(runEdit(root, { path: "f.json", old_string: '{"a": 1}', new_string: '{"a": }' })).rejects.toThrow(
      "edit would break the syntax of f.json",
    );
    expect(readFileSync(join(root, "f.json"), "utf8")).toBe('{"a": 1}\n');
  });

  test("an unknown extension skips the gate", async () => {
    const { root } = setup("unknown-ext");
    write(root, "f.xyz", "const x = ;\n");
    const out = await runEdit(root, { path: "f.xyz", old_string: "const x = ;", new_string: "const x = 1;" });
    expect(out.replacements).toBe(1);
    expect(readFileSync(join(root, "f.xyz"), "utf8")).toBe("const x = 1;\n");
  });
});

const loop = (): GraphManifestSpec => ({
  id: "edit-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  planEnvelope: {
    allowedTools: ["read_file", "write_file", "edit_file"],
    maxEffectClass: "persistent_effect",
    allowOutsideRoot: false,
  },
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const registry = createRegistry([readFileTool, writeFileTool, editFileTool]);

const deniedReasons = (db: ReturnType<typeof openLog>, runId: string) =>
  readRun(db, runId)
    .filter((e) => e.kind === "tool.denied")
    .map((e) => (JSON.parse(e.payload) as { reason: string }).reason);

describe("edit_file through the engine", () => {
  test("an edit over an existing unread file is refused", async () => {
    const { root, stateDir, db } = setup("engine-unread");
    write(root, "f.txt", "alpha\n");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "e1", name: "edit_file", args: { path: "f.txt", old_string: "alpha", new_string: "beta" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "ef-unread", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("succeeded");
    expect(deniedReasons(db, "ef-unread")).toEqual(["read f.txt before writing it"]);
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("alpha\n");
    expect(verifyProjections(db, "ef-unread").ok).toBe(true);
    db.close();
  });

  test("an edit of a stale file is refused", async () => {
    const { root, stateDir, db } = setup("engine-stale");
    write(root, "f.txt", "alpha\n");
    const provider = createStubProvider((_req, turn) => {
      if (turn === 0) return stubTurn({ calls: [{ id: "r1", name: "read_file", args: { path: "f.txt" } }] });
      if (turn === 1) {
        writeFileSync(join(root, "f.txt"), "external\n");
        return stubTurn({ calls: [{ id: "e1", name: "edit_file", args: { path: "f.txt", old_string: "external", new_string: "beta" } }] });
      }
      return stubTurn({ text: "done" });
    });
    const out = await runGraph(db, "ef-stale", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("succeeded");
    expect(deniedReasons(db, "ef-stale")).toEqual(["f.txt changed since it was read; read it again"]);
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("external\n");
    expect(verifyProjections(db, "ef-stale").ok).toBe(true);
    db.close();
  });

  test("read then edit succeeds and records the new hash", async () => {
    const { root, stateDir, db } = setup("engine-ok");
    write(root, "f.txt", "alpha\n");
    const provider = createStubProvider((_req, turn) => {
      if (turn === 0) return stubTurn({ calls: [{ id: "r1", name: "read_file", args: { path: "f.txt" } }] });
      if (turn === 1) return stubTurn({ calls: [{ id: "e1", name: "edit_file", args: { path: "f.txt", old_string: "alpha", new_string: "beta" } }] });
      if (turn === 2) return stubTurn({ calls: [{ id: "e2", name: "edit_file", args: { path: "f.txt", old_string: "beta", new_string: "gamma" } }] });
      return stubTurn({ text: "done" });
    });
    const baseOpts = { mode: "build" as const, projectRoot: root, stateDir, provider, registry };
    const out = await runGraph(db, "ef-ok", loop(), baseOpts);
    expect(out.status).toBe("paused");
    expect(deniedReasons(db, "ef-ok")).toEqual([]);
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("gamma\n");
    const confirmed = await resumeGraph(db, "ef-ok", { ...baseOpts, humanApprovalId: "h-ef-ok" });
    expect(confirmed.status).toBe("succeeded");
    expect(verifyProjections(db, "ef-ok").ok).toBe(true);
    db.close();
  });
});
