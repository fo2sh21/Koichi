import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { findExternalEdits } from "../src/core/store/external-edits.ts";
import { collectLoggedWrites } from "../src/core/store/logged-writes.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { buildVerifierRecord } from "../src/core/verifier-record/record.ts";
import { restoreLaterRunWrites } from "../src/daemon/sessions/rewind-files.ts";
import { loadCliOperatorConfig } from "../src/runtime/operator-setup.ts";
import { createToolCatalog } from "../src/tools/catalog.ts";
import { catalogExecOpts } from "../src/tools/code-graph-registry.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { cleanupScratch, logCustomToolResult, makeCustomTool, makeScratch } from "./e1-catalog-helpers.ts";

afterAll(cleanupScratch);

describe("E1 tool catalog plumbing", () => {
  test("createToolCatalog builds variants from the supplied base, caches identical shapes, and populates knownTools", () => {
    const custom = makeCustomTool({ name: "custom_probe", tier: "read", effectClass: "read" });
    const baseTools = [...defaultRegistry().tools.values(), custom];
    const customBase = createRegistry(baseTools);
    const catalog = createToolCatalog(customBase);

    expect(catalog.base).toBe(customBase);
    expect(catalog.forCodeGraph(undefined)).toBe(customBase);
    expect(catalog.forCodeGraph({ enabled: false, outlineFirstRead: false })).toBe(customBase);
    expect(catalogExecOpts(catalog, undefined)).toEqual({ registry: customBase });
    expect(catalogExecOpts(catalog, effectiveCodeGraph({ enabled: false }, undefined))).toEqual({ registry: customBase });

    const cgBasic = effectiveCodeGraph({ enabled: true, outlineFirstRead: false, navTools: true }, undefined);
    const regBasic1 = catalog.forCodeGraph(cgBasic);
    const regBasic2 = catalog.forCodeGraph({ enabled: true, outlineFirstRead: false, dependents: true, historyTools: true, ledger: true, contextTools: true });
    expect(regBasic1).toBe(regBasic2);
    expect(regBasic1).not.toBe(customBase);
    expect(regBasic1.tools.has("custom_probe")).toBe(true);
    expect(regBasic1.tools.has("find_symbol")).toBe(true);
    expect(regBasic1.tools.has("run_script")).toBe(true);
    expect(catalogExecOpts(catalog, cgBasic)).toEqual({ codeGraph: cgBasic, registry: regBasic1 });

    const regOutline = catalog.forCodeGraph({ enabled: true, outlineFirstRead: true });
    const regNoScript = catalog.forCodeGraph({ enabled: true, outlineFirstRead: false, codeMode: false });
    const regHistory = catalog.forCodeGraph({ enabled: true, outlineFirstRead: false, historyTools: true });
    const regContextOnly = catalog.forCodeGraph({ enabled: true, outlineFirstRead: false, historyTools: false, contextTools: true });
    const regFull = catalog.forCodeGraph({
      enabled: true,
      outlineFirstRead: true,
      historyTools: true,
      contextTools: true,
      ledger: true,
    });
    expect(regOutline).not.toBe(regBasic1);
    expect(regNoScript.version).not.toBe(regBasic1.version);
    expect(regHistory.version).not.toBe(regBasic1.version);
    expect(regContextOnly).toBe(catalog.forCodeGraph({ enabled: true, outlineFirstRead: false }));
    expect(regFull.tools.has("history_find")).toBe(true);
    expect(regFull.tools.has("context_list")).toBe(true);
    expect(regFull.tools.has("note_decision")).toBe(true);

    for (const expected of [
      "custom_probe",
      "read_file",
      "find_symbol",
      "outline",
      "read_symbol",
      "repo_map",
      "run_script",
      "history_find",
      "history_expand",
      "context_list",
      "context_expand",
      "context_fold",
      "context_file",
      "note_decision",
    ]) {
      expect(catalog.knownTools.has(expected)).toBe(true);
    }
  });

  test("loadCliOperatorConfig accepts code-graph-only and custom catalog tools in approvals.allow while rejecting unknown tools", () => {
    const saved = process.env[USER_CONFIG_ENV];
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, root, stateDir } = makeScratch("lma-e1-allow-");
      const custom = makeCustomTool({ name: "catalog_only_tool", tier: "read", effectClass: "read" });
      const catalog = createToolCatalog(createRegistry([...defaultRegistry().tools.values(), custom]));

      writeFileSync(
        join(base, "config.json"),
        JSON.stringify({
          approvals: {
            allow: [
              "find_symbol",
              "outline",
              "read_symbol",
              "repo_map",
              "run_script",
              "history_find",
              "context_list",
              "note_decision",
              "catalog_only_tool",
              "self_config",
              "definitely_unknown_tool",
            ],
          },
        }),
        "utf8",
      );

      const loaded = loadCliOperatorConfig(stateDir, root, catalog.knownTools);
      expect(loaded.approvalsAllow).toEqual([
        "find_symbol",
        "outline",
        "read_symbol",
        "repo_map",
        "run_script",
        "history_find",
        "context_list",
        "note_decision",
        "catalog_only_tool",
      ]);
      expect(loaded.warnings).toHaveLength(2);
      expect(loaded.warnings[0]).toContain("self_config");
      expect(loaded.warnings[1]).toContain("definitely_unknown_tool");
    } finally {
      if (saved === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = saved;
    }
  });

  test("collectLoggedWrites, findExternalEdits, buildVerifierRecord, and restoreLaterRunWrites use the run/session registry", () => {
    const { root, stateDir } = makeScratch("lma-e1-writes-");
    const db = openLog(":memory:");
    try {
      const target = join(root, "tests", "sample.test.ts");
      mkdirSync(join(root, "tests"), { recursive: true });
      writeFileSync(target, 'import { expect, test } from "bun:test";\ntest("a", () => {\n  expect(1).toBe(1);\n});\n', "utf8");

      const runId = "r-writes";
      startRun(db, runId);
      const preCkpt = createCheckpoint(db, runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

      writeFileSync(target, 'import { expect, test } from "bun:test";\ntest("a", () => {\n});\n', "utf8");
      logCustomToolResult(db, runId, stateDir, "custom_tool", target, { existedBefore: false });
      const snap = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });

      const regAsRead = createRegistry([
        ...defaultRegistry().tools.values(),
        makeCustomTool({ name: "custom_tool", tier: "read", effectClass: "read" }),
      ]);
      const regAsWrite = createRegistry([
        ...defaultRegistry().tools.values(),
        makeCustomTool({ name: "custom_tool", tier: "write", effectClass: "file_write" }),
      ]);

      expect(collectLoggedWrites(db, [runId], 0, { projectRoot: root, stateDir, registry: regAsRead }).writes.size).toBe(0);
      expect(findExternalEdits(db, { runIds: [runId], projectRoot: root, stateDir, nowTree: snap.treeRef, registry: regAsRead }).paths).toEqual([
        "tests/sample.test.ts",
      ]);

      expect(collectLoggedWrites(db, [runId], 0, { projectRoot: root, stateDir, registry: regAsWrite }).writes.size).toBe(1);
      expect(findExternalEdits(db, { runIds: [runId], projectRoot: root, stateDir, nowTree: snap.treeRef, registry: regAsWrite }).paths).toEqual([]);

      const verRead = buildVerifierRecord(db, runId, {
        stateDir,
        rootReal: root,
        treeRef: snap.treeRef,
        registry: regAsRead,
        input: { ok: true, kind: "test" },
      });
      const verWrite = buildVerifierRecord(db, runId, {
        stateDir,
        rootReal: root,
        treeRef: snap.treeRef,
        registry: regAsWrite,
        input: { ok: true, kind: "test" },
      });
      expect(verRead.label).toBe("PASS");
      expect(verWrite.label).toBe("PASS (TEST_SUITE_MODIFIED)");
      expect(verWrite.suiteModified?.removedAssertions).toEqual([{ path: "tests/sample.test.ts", lines: 1 }]);

      expect(
        restoreLaterRunWrites({
          db,
          runId,
          manifestRef: preCkpt.manifestRef,
          stateDir,
          registry: regAsRead,
        }),
      ).toEqual([]);
      expect(readFileSync(target, "utf8")).not.toContain("expect(1).toBe(1)");

      const restored = restoreLaterRunWrites({
        db,
        runId,
        manifestRef: preCkpt.manifestRef,
        stateDir,
        registry: regAsWrite,
      });
      expect(restored).toEqual([target]);
      expect(readFileSync(target, "utf8")).toContain("expect(1).toBe(1)");
    } finally {
      db.close();
    }
  });
});
