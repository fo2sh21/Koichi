import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptToolNames } from "../src/codemode/profile.ts";
import { foldOutput } from "../src/codemode/sandbox.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { compilePrefix } from "../src/context/compiler.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphExecutorOptions } from "../src/graph/engine/types.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { codeGraphExecOpts, codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function project(): { root: string; stateDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-run-script-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (const n of ["a", "b", "c"]) writeFileSync(join(root, "src", `${n}.ts`), `export function ${n}Fn() {\n  return "${n}-body";\n}\n`);
  writeFileSync(join(root, ".env"), "SECRET_CANARY=1\n");
  return { root, stateDir };
}

type Payload = Record<string, unknown>;
const payloads = (db: ReturnType<typeof openLog>, runId: string, kind: string): Payload[] =>
  readRun(db, runId).filter((e) => e.kind === kind).map((e) => JSON.parse(e.payload) as Payload);

async function runWith(code: string, extra: Partial<GraphExecutorOptions> = {}, setup?: (root: string) => void) {
  const { root, stateDir } = project();
  setup?.(root);
  const db = openLog(":memory:");
  const provider = scripted([
    { proposals: [{ tool: "run_script", args: { code } }] },
    { finalAnswer: "done", stopReason: "completed" },
  ]);
  const id = `rs-${Math.random().toString(36).slice(2, 8)}`;
  const out = await runGraph(db, id, buildReActGraph({ id, tier: "direct", prompt: "look", verify: { verifierKind: "effects_hash" } }), {
    mode: "build",
    projectRoot: root,
    stateDir,
    provider,
    alwaysAllow: true,
    ...codeGraphExecOpts(effectiveCodeGraph(undefined, undefined)),
    ...extra,
  });
  return { out, db, id, provider, after: JSON.stringify(provider.requests[1] ?? null).split('"role":"tool"').slice(1).join("") };
}

describe("run_script (code mode, read-only profile)", () => {
  test("is offered with guidance to use it only for planned independent calls, and is gone when code mode is off", () => {
    const on = codeGraphRegistry(effectiveCodeGraph(undefined, undefined));
    expect(on.tools.has("run_script")).toBe(true);
    const prefix = compilePrefix(on);
    expect(prefix).toContain("## Code mode");
    expect(prefix).toContain("confidently plan several independent calls up front");
    expect(prefix).toContain("or you are not sure, call the tools one at a time");
    expect(prefix).toContain("read_file");
    expect(scriptToolNames(on)).toEqual(["current_time", "find_symbol", "list_dir", "outline", "read_file", "read_symbol", "repo_map", "search_corpus"]);
    expect(prefix).toContain(`Script tools: ${scriptToolNames(on).join(", ")}.`);
    const off = codeGraphRegistry(effectiveCodeGraph(undefined, { enabled: false }));
    expect(off.tools.has("run_script")).toBe(false);
    expect(compilePrefix(off)).not.toContain("## Code mode");
  });

  test("parallel inner reads all run as tagged script calls and only the printed text reaches the model", async () => {
    const code = `const files = ["a", "b", "c", "a", "b", "c"].map((n) => "src/" + n + ".ts");
const bodies = await Promise.all(files.map((path) => tools.read_file({ path })));
text("lengths " + bodies.map((b) => String(b).includes("-body")).join(","));`;
    const { out, db, id, after } = await runWith(code);
    try {
      expect(out.status).toBe("succeeded");
      expect(after).toContain("lengths true,true,true,true,true,true");
      expect(after).not.toContain("a-body");
      const proposed = payloads(db, id, "tool.proposed");
      const outer = proposed.filter((p) => p.tool === "run_script");
      const inner = proposed.filter((p) => p.tool === "read_file");
      expect(outer).toHaveLength(1);
      expect(inner).toHaveLength(6);
      for (const p of inner) expect((p.caller as Payload | undefined)?.kind).toBe("script");
      const results = payloads(db, id, "tool.result").filter((p) => p.tool === "read_file");
      expect(results).toHaveLength(6);
      for (const r of results) expect((r.caller as Payload | undefined)?.kind).toBe("script");
    } finally {
      db.close();
    }
  });

  test("writes, floor files and unknown tools fail inside the script and the run carries on", async () => {
    const code = `const out = [];
for (const f of [() => tools.write_file({ path: "x.txt", content: "x" }), () => tools.read_file({ path: ".env" }), () => tools.run_cmd({ command: "ls" })]) {
  try { await f(); out.push("ok"); } catch (e) { out.push("err:" + e.message.slice(0, 60)); }
}
text(out.join("\\n"));`;
    const { out, db, id, after } = await runWith(code);
    try {
      expect(out.status).toBe("succeeded");
      expect(after).not.toContain("SECRET_CANARY");
      const result = after;
      expect(result.match(/err:/g)?.length).toBe(3);
      expect(payloads(db, id, "tool.proposed").filter((p) => p.tool === "write_file" || p.tool === "run_cmd")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("an inner call that would need approval fails in the script instead of pausing the run", async () => {
    const permissions = mergePermissions(DEFAULT_TABLE, { build: { readProject: "ask" } }, undefined);
    const code = `try { await tools.read_file({ path: "src/a.ts" }); text("read it"); } catch (e) { text("refused: " + e.message); }`;
    const { out, db, after } = await runWith(code, { alwaysAllow: false, approvalsAllow: ["run_script"], permissions });
    try {
      expect(out.status).toBe("succeeded");
      expect(after).toContain("refused: read_file needs approval");
    } finally {
      db.close();
    }
  });

  test("failing and repeated inner calls do not trip the run's failure or repeat breakers", async () => {
    const code = `let n = 0;
for (let i = 0; i < 8; i++) { try { await tools.read_file({ path: "missing" + i + ".ts" }); } catch { n++; } }
for (let i = 0; i < 8; i++) await tools.read_file({ path: "src/a.ts" });
text("failed " + n);`;
    const { out, db, after } = await runWith(code);
    try {
      expect(out.status).toBe("succeeded");
      expect(after).toContain("failed 8");
    } finally {
      db.close();
    }
  });

  test("a script error comes back as a failed tool result with what it printed", async () => {
    const { out, db, after } = await runWith(`text("before"); throw new Error("boom");`);
    try {
      expect(out.status).toBe("succeeded");
      expect(after).toContain("boom");
      expect(after).toContain("before");
    } finally {
      db.close();
    }
  });


  test("inner results are scrubbed before the script sees them, so a script cannot reshape a secret past the scrubber", async () => {
    const key = "sk-ant-" + "a1b2c3d4e5f6g7h8i9j0";
    const code = `const t = await tools.read_file({ path: "src/k.ts" }); text(t.split("").reverse().join(""));`;
    const { out, db, after } = await runWith(code, {}, (root) => writeFileSync(join(root, "src", "k.ts"), `export const k = "${key}";\n`));
    try {
      expect(out.status).toBe("succeeded");
      expect(after).not.toContain(key.split("").reverse().join(""));
      expect(after).not.toContain("a1b2c3d4e5f6g7h8i9j0".split("").reverse().join(""));
    } finally {
      db.close();
    }
  });

  test("interrupting the run mid-script stops the script and no inner call runs after the run ends", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 400);
    const code = `for (let i = 0; i < 200; i++) await tools.read_file({ path: "src/" + "abc"[i % 3] + ".ts", start_line: 1, end_line: 1 + (i % 2) });`;
    const { out, db, id } = await runWith(code, { signal: ac.signal });
    try {
      expect(out.status).toBe("interrupted");
      expect(payloads(db, id, "tool.proposed").filter((p) => p.tool === "read_file").length).toBeGreaterThan(2);
      const events = readRun(db, id);
      const end = events.findIndex((e) => ["run.paused", "run.interrupted", "run.failed", "run.succeeded"].includes(e.kind));
      expect(end).toBeGreaterThan(-1);
      await new Promise((r) => setTimeout(r, 300));
      const later = readRun(db, id).slice(end + 1).filter((e) => e.kind === "tool.proposed");
      expect(later).toHaveLength(0);
      expect(payloads(db, id, "tool.result").filter((p) => p.tool === "run_script" && p.ok === true)).toHaveLength(0);
    } finally {
      db.close();
    }
  });
  test("large output is folded", () => {
    const folded = foldOutput("x".repeat(20_000));
    expect(folded.length).toBeLessThan(16_200);
    expect(folded).toContain("output folded");
  });
});
