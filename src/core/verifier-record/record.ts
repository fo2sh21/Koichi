import type { ToolRegistry } from "../../tools/registry.ts";
import { relative, sep } from "node:path";
import type { SqlDb as Database } from "../sqlite.ts";
import { collectLoggedWrites } from "../store/logged-writes.ts";
import type { TestCounts } from "./test-command.ts";
import { DEFAULT_TEST_GLOBS, testSuiteFingerprint } from "./fingerprint.ts";
import { compareTestSuites, isModified, type SuiteModified } from "./compare.ts";

export interface VerifierInput {
  ok: boolean;
  kind: string;
  nodeId?: string;
  reason?: string;
  command?: string;
  counts?: TestCounts | null;
}

export interface VerifierRecord extends VerifierInput {
  testSuiteFingerprint: string;
  testFiles: number;
  changedTestFiles: string[];
  suiteModified: SuiteModified | null;
  label: "PASS" | "FAIL" | "PASS (TEST_SUITE_MODIFIED)";
}

function baseTree(db: Database, runId: string): string | null {
  const row = db
    .query("SELECT tree_ref FROM checkpoints WHERE run_id = ? AND tree_ref IS NOT NULL ORDER BY id ASC LIMIT 1")
    .get(runId) as { tree_ref: string } | null;
  return row?.tree_ref ?? null;
}

function previousCount(db: Database, runId: string, command: string | undefined): number | undefined {
  if (command === undefined) return undefined;
  const rows = db
    .query("SELECT verifier FROM checkpoints WHERE run_id = ? AND trigger = 'POST_VERIFIER' AND verifier IS NOT NULL ORDER BY id DESC")
    .all(runId) as { verifier: string }[];
  for (const r of rows) {
    try {
      const v = JSON.parse(r.verifier) as { command?: unknown; counts?: { total?: unknown } | null };
      if (v.command === command && typeof v.counts?.total === "number") return v.counts.total;
    } catch {}
  }
  return undefined;
}

function touched(
  db: Database,
  runId: string,
  rootReal: string,
  registry: ToolRegistry,
  stateDir?: string,
): { paths: Set<string>; unknownAll: boolean } {
  const out = new Set<string>();
  let unknownAll = false;
  try {
    const res = collectLoggedWrites(db, [runId], 0, { projectRoot: rootReal, stateDir, registry });
    if (res.unknownAll) unknownAll = true;
    for (const w of res.writes.values()) {
      const rel = relative(rootReal, w.abs);
      if (rel && !rel.startsWith("..")) out.add(rel.split(sep).join("/"));
    }
    if (res.unknownHook) {
      for (const abs of res.unknownHook) {
        const rel = relative(rootReal, abs);
        if (rel && !rel.startsWith("..")) out.add(rel.split(sep).join("/"));
      }
    }
  } catch {}
  return { paths: out, unknownAll };
}

export function buildVerifierRecord(
  db: Database,
  runId: string,
  opts: { stateDir?: string; rootReal: string; treeRef: string; input: VerifierInput; registry: ToolRegistry; testGlobs?: readonly string[] },
): VerifierRecord {
  const globs = opts.testGlobs ?? DEFAULT_TEST_GLOBS;
  const now = testSuiteFingerprint(opts.stateDir, opts.treeRef, globs);
  const baseRef = baseTree(db, runId) ?? opts.treeRef;
  const base = baseRef === opts.treeRef ? now : testSuiteFingerprint(opts.stateDir, baseRef, globs);
  const t = touched(db, runId, opts.rootReal, opts.registry, opts.stateDir);
  const touchedPaths = t.unknownAll
    ? new Set([...base.files.map((f) => f.path), ...now.files.map((f) => f.path), ...t.paths])
    : t.paths;
  const cmp = compareTestSuites(opts.stateDir, base, now, {
    touchedPaths,
    prevCount: previousCount(db, runId, opts.input.command),
    count: opts.input.counts?.total,
  });
  const modified = isModified(cmp);
  const { input } = opts;
  return {
    ok: input.ok,
    kind: input.kind,
    ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.command !== undefined ? { command: input.command } : {}),
    ...(input.counts ? { counts: input.counts } : {}),
    testSuiteFingerprint: now.fingerprint,
    testFiles: now.files.length,
    changedTestFiles: cmp.changedFiles,
    suiteModified: modified
      ? { deletedFiles: cmp.deletedFiles, countDrop: cmp.countDrop, removedAssertions: cmp.removedAssertions }
      : null,
    label: !input.ok ? "FAIL" : modified ? "PASS (TEST_SUITE_MODIFIED)" : "PASS",
  };
}
