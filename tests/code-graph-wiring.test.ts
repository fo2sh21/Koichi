import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { codeGraphExecOpts, codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const STORE = ["export class UserStore {", "  getUserName(id: string): string {", "    const v = id.trim();", "    return v;", "  }", "}", ""].join("\n");
const BIG = [...Array.from({ length: 320 }, (_, i) => `export function f${i}() {\n  const a = ${i};\n  const b = a + 1;\n  return b;\n}`), ""].join("\n");

function project(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-cg-wiring-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "store.ts"), STORE);
  writeFileSync(join(root, "src", "big.ts"), BIG);
  return { root, stateDir };
}

test("with the code graph off the registry, prefix and transcript are exactly as before", async () => {
  expect(codeGraphRegistry(undefined)).toBe(defaultRegistry());
  expect(codeGraphRegistry({ enabled: false, outlineFirstRead: true })).toBe(defaultRegistry());
  expect(codeGraphExecOpts(effectiveCodeGraph({ enabled: false }, undefined))).toEqual({});
  const { root, stateDir } = project();
  const db = openLog(":memory:");
  try {
    const provider = scripted([{ finalAnswer: "ok", stopReason: "completed" }]);
    await runGraph(db, "off-1", buildReActGraph({ id: "off-1", tier: "direct", prompt: "hi" }), { mode: "build", projectRoot: root, stateDir, provider });
    const sent = JSON.stringify(provider.requests[0]);
    expect(sent).not.toContain("find_symbol");
    expect(sent).not.toContain("Code navigation");
    expect(sent).not.toContain("hmap");
  } finally {
    db.close();
  }
});

test("with the code graph on, the model gets the map, the tools, outline-first reads, and read_symbol counts as a read", async () => {
  const reg = codeGraphRegistry(effectiveCodeGraph({ repoMap: true }, undefined));
  expect([...reg.tools.keys()].filter((n) => ["find_symbol", "outline", "read_symbol", "repo_map"].includes(n)).sort()).toEqual(["find_symbol", "outline", "read_symbol", "repo_map"]);
  expect(reg.version).not.toBe(defaultRegistry().version);
  const { root, stateDir } = project();
  const db = openLog(":memory:");
  try {
    const provider = scripted([
      { proposals: [{ tool: "find_symbol", args: { query: "getUserName" } }] },
      { proposals: [{ tool: "read_symbol", args: { handle: "src/store.ts#UserStore.getUserName" } }] },
      { proposals: [{ tool: "edit_file", args: { path: "src/store.ts", old_string: "id.trim()", new_string: "id.trim().toLowerCase()" } }] },
      { proposals: [{ tool: "read_file", args: { path: "src/big.ts" } }] },
      { proposals: [{ tool: "read_file", args: { path: "src/big.ts", start_line: 6, end_line: 7 } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const manifest = buildReActGraph({ id: "on-1", tier: "direct", prompt: "lowercase names", verify: { verifierKind: "effects_hash" } });
    const out = await runGraph(db, "on-1", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      alwaysAllow: true,
      ...codeGraphExecOpts(effectiveCodeGraph({ repoMap: true }, undefined)),
    });
    expect({ status: out.status, reason: out.reason, n: provider.requests.length }).toEqual({ status: "succeeded", reason: undefined, n: 6 });
    const first = JSON.stringify(provider.requests[0]);
    expect(first).toContain("## Code navigation");
    expect(first).toContain("hmap");
    expect(first).toContain("store.ts: UserStore");
    expect(JSON.stringify(provider.requests[1])).toContain("src/store.ts#UserStore.getUserName  method  L2-5");
    expect(readFileSync(join(root, "src", "store.ts"), "utf8")).toContain("id.trim().toLowerCase()");
    const afterRead = JSON.stringify(provider.requests[4]);
    expect(afterRead).toContain("Outline only.");
    expect(afterRead).toContain("(3 lines)");
    expect(JSON.stringify(provider.requests[5])).toContain("6-7 of");
    expect(first.match(/hmap/g)?.length).toBe(JSON.stringify(provider.requests[5]).match(/hmap/g)?.length);
  } finally {
    db.close();
  }
});

test("find_symbol alone does not count as reading the file", async () => {
  const { root, stateDir } = project();
  const db = openLog(":memory:");
  try {
    const provider = scripted([
      { proposals: [{ tool: "find_symbol", args: { query: "getUserName" } }] },
      { proposals: [{ tool: "edit_file", args: { path: "src/store.ts", old_string: "id.trim()", new_string: "id" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    await runGraph(db, "neg-1", buildReActGraph({ id: "neg-1", tier: "direct", prompt: "x", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      alwaysAllow: true,
      ...codeGraphExecOpts(effectiveCodeGraph(undefined, undefined)),
    });
    expect(readFileSync(join(root, "src", "store.ts"), "utf8")).toBe(STORE);
    expect(JSON.stringify(provider.requests[2])).toContain("read src/store.ts before writing it");
  } finally {
    db.close();
  }
});
