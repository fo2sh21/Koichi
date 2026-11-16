import { afterAll, describe, test, expect } from "bun:test";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { check, getAlwaysAllow, setAlwaysAllow } from "../src/gateway/gateway.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { runSlice } from "../src/executor/executor.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { checkWritePath, writeFileTool } from "../src/tools/write_file.ts";

function scratch(name: string): { root: string; ext: string; stateDir: string } {
  const base = join(tmpdir(), `lma-p2-wf-${process.pid}-${name}-${Date.now()}`);
  __scratchDirs.push(base);
  rmSync(base, { recursive: true, force: true });
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, ext, stateDir };
}

describe("P2.1 & P2.2: write_file security, folder boundary & alwaysAllow", () => {
  test("sanitizes UNC, device namespaces, 8.3 short-names (with and without extensions), DOS stems, and control chars", () => {
    const { root } = scratch("sanitize");
    const badPaths = [
      "\\\\server\\share\\file.txt",
      "//server/share/file.txt",
      "\\\\?\\C:\\file.txt",
      "\\??\\C:\\file.txt",
      "CREDEN~1.JSO",
      "sub/TASKS~1.JSO",
      "GIT~1/config",
      "CON.txt",
      "sub/NUL.json",
      "LPT1.log",
      "file\x00.txt",
      "trailingdot./a.txt",
      "trailingspace /a.txt",
    ];
    for (const p of badPaths) {
      const res = checkWritePath({ path: p, content: "hi" }, root);
      expect("reason" in res).toBe(true);
      const rRead = readFileTool.validate({ path: p }, root);
      expect(typeof rRead).toBe("string");
    }
  });

  test("rejects external contentRef, binary NUL bytes, >1MiB payloads, and secret value patterns", () => {
    const { root } = scratch("payload-guards");
    expect("reason" in checkWritePath({ path: "a.txt", content: "ok", contentRef: "abcd" }, root)).toBe(true);
    expect("reason" in checkWritePath({ path: "a.txt", content: "hello\0world" }, root)).toBe(true);
    expect("reason" in checkWritePath({ path: "a.txt", content: "x".repeat(1_048_577) }, root)).toBe(true);
    expect("reason" in checkWritePath({ path: "a.txt", content: "key=sk-1234567890abcdef" }, root)).toBe(true);
  });

  test("blocks secret paths (.env, .git/config, .ssh, *.db, stateDir) and promotes .git/hooks to self_config", () => {
    const { root, stateDir } = scratch("secrets");
    for (const sec of [".env", ".env.local", ".git/config", ".ssh/id_rsa", "data.db", "data.db-wal"]) {
      const res = checkWritePath({ path: sec, content: "x" }, root, { stateDir });
      expect("reason" in res).toBe(true);
    }

    const hookCheck = checkWritePath({ path: ".git/hooks/pre-commit", content: "#!/bin/sh" }, root, { stateDir });
    expect("reason" in hookCheck).toBe(false);
    if (!("reason" in hookCheck)) {
      expect(hookCheck.effectiveEffectClass).toBe("self_config");
    }

    // Gateway always asks for self_config even inside projectRoot in build mode with alwaysAllow=true!
    const db = openLog(":memory:");
    const v = check(
      "write_file",
      { path: ".git/hooks/pre-commit", content: "#!/bin/sh" },
      { mode: "build", projectRoot: root, stateDir },
    );
    expect(v.verdict).toBe("ask");
    expect(v.effectiveEffectClass).toBe("self_config");
    expect(v.askScope).toBe("always_ask_class");
  });

  test("rejects hardlinked files (nlink > 1) in both read_file and write_file", () => {
    const { root } = scratch("hardlink");
    const a = join(root, "a.txt");
    const b = join(root, "b.txt");
    writeFileSync(a, "shared");
    linkSync(a, b);

    expect(typeof readFileTool.validate({ path: "a.txt" }, root)).toBe("string");
    const w = checkWritePath({ path: "a.txt", content: "mutate" }, root);
    expect("reason" in w).toBe(true);
    if ("reason" in w) {
      expect(w.reason).toContain("hardlinked");
    }
  });

  test("pre-validates create_only and CAS before creating any missing parent directories", () => {
    const { root, stateDir } = scratch("precheck");
    writeFileSync(join(root, "existing.txt"), "v1");
    expect(() =>
      writeFileTool.run({ path: "existing.txt", content: "v2", mode: "create_only" }, { projectRoot: root, stateDir }),
    ).toThrow(/create_only/);
    expect(readFileSync(join(root, "existing.txt"), "utf8")).toBe("v1");

    // CAS on non-existent nested path must fail BEFORE creating nested/dir/
    expect(() =>
      writeFileTool.run(
        { path: "nested/dir/new.txt", content: "v2", expectedSha256: "0".repeat(64) },
        { projectRoot: root, stateDir },
      ),
    ).toThrow(/CAS precondition failed/);
    expect(existsSync(join(root, "nested"))).toBe(false);
  });

  test("segment-by-segment mkdir, atomic write, and pre/post snapshot blobs", () => {
    const { root, stateDir } = scratch("atomic");
    const out1 = writeFileTool.run(
      { path: "a/b/c.txt", content: "first-version" },
      { projectRoot: root, stateDir },
    ) as {
      existedBefore: boolean;
      preSha256: string | null;
      postSha256: string;
      backupBlobRef: string | null;
      postBlobRef: string | null;
      createdDirs: string[];
    };
    expect(out1.existedBefore).toBe(false);
    expect(out1.preSha256).toBeNull();
    expect(out1.backupBlobRef).toBeNull();
    expect(typeof out1.postBlobRef).toBe("string");
    expect(out1.createdDirs.length).toBe(2);
    expect(readFileSync(join(root, "a/b/c.txt"), "utf8")).toBe("first-version");

    const out2 = writeFileTool.run(
      { path: "a/b/c.txt", content: "second-version", expectedSha256: out1.postSha256 },
      { projectRoot: root, stateDir },
    ) as {
      existedBefore: boolean;
      preSha256: string | null;
      postSha256: string;
      backupBlobRef: string | null;
    };
    expect(out2.existedBefore).toBe(true);
    expect(out2.preSha256).toBe(out1.postSha256);
    expect(out2.backupBlobRef).toBe(out1.postSha256);
    expect(readFileSync(join(root, "a/b/c.txt"), "utf8")).toBe("second-version");
  });

  test("permission modes: plan denies writes, sync runSlice denies write_file, outside-root asks unless alwaysAllow toggled", async () => {
    const { root, ext, stateDir } = scratch("modes");
    const db = openLog(":memory:");

    // Plan mode denies write_file
    const vPlan = check("write_file", { path: "in.txt", content: "hi" }, { mode: "plan", projectRoot: root });
    expect(vPlan.verdict).toBe("deny");

    // Sync runSlice denies write_file even in build mode
    const syncOut = runSlice(
      db,
      "sync-write-deny",
      { tool: "write_file", args: { path: "in.txt", content: "hi" } },
      { mode: "build", projectRoot: root, stateDir },
    );
    expect(syncOut.outcome).toBe("denied");

    // Outside-root write in build mode without alwaysAllow pauses at awaiting-ask; >64KiB payload stages in staging/ and redacts tool.proposed & tool.approved
    const targetExtFile = join(ext, "big.txt");
    const bigContent = "A".repeat(70_000);
    const manifest: GraphManifestSpec = {
      id: "ext-write-graph",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "act-w",
      planEnvelope: {
        allowedTools: ["write_file"],
        maxEffectClass: "file_write",
        allowOutsideRoot: true,
      },
      nodes: [
        { id: "act-w", kind: "act", tool: "write_file", args: { path: targetExtFile, content: bigContent } },
        { id: "ver-w", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "act-w" } },
        { id: "stop-w", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "act-w", to: "ver-w" },
        { from: "ver-w", to: "stop-w", when: "pass" },
      ],
    };

    const paused = await runGraph(db, "ext-run", manifest, {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      approvePlan: true,
      stateDir,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-ask");
    expect(existsSync(targetExtFile)).toBe(false);

    // Check that tool.proposed redacted the >64KiB content
    const propEv = paused.events.find((e) => e.kind === "tool.proposed")!;
    expect(JSON.parse(propEv.payload).args.content).toBe("[deferred-over-64k]");

    // Resume with humanApprovalId promotes from staging/ -> writes file -> VerifyNode inspects approved outside-root file -> succeeds!
    const resumed = await resumeGraph(db, "ext-run", {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      humanApprovalId: "approval-1",
      stateDir,
    });
    expect(resumed.status).toBe("succeeded");
    expect(readFileSync(targetExtFile, "utf8")).toBe(bigContent);
    const appEv = resumed.events.find((e) => e.kind === "tool.approved")!;
    expect(JSON.parse(appEv.payload).args.content).toBe("[deferred-over-64k]");

    // Toggle alwaysAllow on a second run and verify policy.always_allow_changed is logged and outside-root write within allowedRoots proceeds without ask
    const db2 = openLog(":memory:");
    const targetExt2 = join(ext, "auto-ok.txt");
    const m2: GraphManifestSpec = {
      ...manifest,
      id: "ext-write-2",
      nodes: [
        { id: "act-w", kind: "act", tool: "write_file", args: { path: targetExt2, content: "small-ok" } },
        { id: "ver-w", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "act-w" } },
        { id: "stop-w", kind: "stop", stopDisposition: "succeeded" },
      ],
    };
    // Pause at plan approval first, toggle alwaysAllow, then resume
    const p2 = await runGraph(db2, "ext-run-2", m2, {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      stateDir,
    });
    expect(p2.status).toBe("paused");
    expect(p2.pauseReason).toBe("awaiting-plan-approval");
    expect(getAlwaysAllow(db2, "ext-run-2")).toBe(false);
    setAlwaysAllow(db2, "ext-run-2", true, "user");
    expect(getAlwaysAllow(db2, "ext-run-2")).toBe(true);
    expect(readRun(db2, "ext-run-2").some((e) => e.kind === "policy.always_allow_changed")).toBe(true);

    const r2 = await resumeGraph(db2, "ext-run-2", {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      approvePlan: true,
      alwaysAllow: true,
      stateDir,
    });
    expect(r2.status).toBe("succeeded");
    expect(readFileSync(targetExt2, "utf8")).toBe("small-ok");
  });
});

// Test hygiene (#8): remove every scratch dir this file created, best effort.
const __scratchDirs: string[] = [];
afterAll(() => {
  for (const d of __scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
