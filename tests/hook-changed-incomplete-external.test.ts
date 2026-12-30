import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTreeCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun, setRunStatus, startRun } from "../src/core/event-log.ts";
import { buildHandoverSeed } from "../src/core/handover.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { findExternalEdits } from "../src/core/store/external-edits.ts";
import { appendHookChanged, HOOK_CHANGED_MAX_FILES, parseHookChangedEvent } from "../src/core/store/hook-changes.ts";
import { collectLoggedWrites } from "../src/core/store/logged-writes.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { fileFromEvents } from "../src/context/recall/file-from-events.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { restoreLaterRunWrites } from "../src/daemon/sessions/rewind-files.ts";
import { executeVerifyNode } from "../src/graph/verifier.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function setupSession() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hc-ext-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const db = openLog(join(stateDir, "harness.db"));
  const registry = defaultRegistry();
  const sessions = new SessionStore(db);
  const sess = sessions.create({ projectRoot, mode: "build" });
  const appPath = join(projectRoot, "app.txt");
  writeFileSync(appPath, "initial app\n", "utf8");
  const t1 = sessions.beginTurn(sess.sessionId);
  startRun(db, t1.runId);
  setRunStatus(db, t1.runId, "approved", "kernel");
  setRunStatus(db, t1.runId, "running", "kernel");
  const preCkpt = createTreeCheckpoint(db, t1.runId, {
    registry,
    label: "PRE_TURN",
    rootReal: projectRoot,
    stateDir,
    snapshot: snapshotWorkspace({ rootReal: projectRoot, stateDir }),
  });
  return { db, registry, sessions, sess, runId: t1.runId, preCkpt, stateDir, projectRoot, appPath };
}

function logWrite(db: ReturnType<typeof openLog>, runId: string, stateDir: string, abs: string, postSha256: string) {
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      nodeId: "n1",
      tool: "write_file",
      effectClass: "file_write",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      ok: true,
      output: { abs, postSha256 },
    },
    { actor: "tool" },
  );
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("incomplete and truncated hook.changed never hide user edits", () => {
  test("secret file, large file, failed post snapshot, and truncated records all block rewind and preserve user files", async () => {
    const cases: Array<{
      name: string;
      emit: (s: ReturnType<typeof setupSession>) => void;
      expectUnknownAll: boolean;
      expectUnknownHookFile?: string;
      expectReasonSubstring?: string;
      expectVerifyReasonSubstring?: string;
    }> = [
      {
        name: "secret file (unstored_file with unknown: true)",
        emit: (s) => {
          writeFileSync(join(s.projectRoot, "secret-note.txt"), "redacted-placeholder\n", "utf8");
          appendHookChanged(s.db, s.runId, {
            hook: "fmt",
            hash: "a".repeat(64),
            when: "settled",
            projectRoot: s.projectRoot,
            stateDir: s.stateDir,
            files: [{ path: "secret-note.txt", postSha256: null, unknown: true }],
            incomplete: true,
            incompleteReason: "unstored_file",
          });
        },
        expectUnknownAll: false,
        expectUnknownHookFile: "secret-note.txt",
        expectReasonSubstring: "unrecorded file hashes",
        expectVerifyReasonSubstring: "effects_hash mismatch",
      },
      {
        name: "file over snapshot limit (unstored_file with unknown: true)",
        emit: (s) => {
          writeFileSync(join(s.projectRoot, "huge.bin"), "too-big-placeholder\n", "utf8");
          appendHookChanged(s.db, s.runId, {
            hook: "fmt",
            hash: "b".repeat(64),
            when: "edit",
            projectRoot: s.projectRoot,
            stateDir: s.stateDir,
            files: [{ path: "huge.bin", postSha256: null, unknown: true }],
            incomplete: true,
            incompleteReason: "unstored_file",
          });
        },
        expectUnknownAll: false,
        expectUnknownHookFile: "huge.bin",
        expectReasonSubstring: "unrecorded file hashes",
        expectVerifyReasonSubstring: "effects_hash mismatch",
      },
      {
        name: "failed post snapshot (post_snapshot_failed)",
        emit: (s) => {
          appendHookChanged(s.db, s.runId, {
            hook: "fmt",
            hash: "c".repeat(64),
            when: "settled",
            projectRoot: s.projectRoot,
            stateDir: s.stateDir,
            files: [],
            incomplete: true,
            incompleteReason: "post_snapshot_failed",
          });
        },
        expectUnknownAll: true,
        expectReasonSubstring: "failed its after-hook snapshot",
      },
      {
        name: "truncated record over 2000 files",
        emit: (s) => {
          const files = Array.from({ length: HOOK_CHANGED_MAX_FILES + 2 }, (_, i) => ({
            path: `gen/f-${i}.ts`,
            postSha256: "d".repeat(64),
          }));
          appendHookChanged(s.db, s.runId, {
            hook: "big",
            hash: "e".repeat(64),
            when: "settled",
            projectRoot: s.projectRoot,
            stateDir: s.stateDir,
            files,
          });
        },
        expectUnknownAll: true,
        expectReasonSubstring: "exceeded 2000 files",
      },
    ];

    for (const c of cases) {
      const s = setupSession();
      try {
        writeFileSync(s.appPath, "model edit\n", "utf8");
        logWrite(s.db, s.runId, s.stateDir, s.appPath, sha256Hex("model edit\n"));
        c.emit(s);
        createTreeCheckpoint(s.db, s.runId, {
          registry: s.registry,
          label: "POST_EXEC",
          rootReal: s.projectRoot,
          stateDir: s.stateDir,
          snapshot: snapshotWorkspace({ rootReal: s.projectRoot, stateDir: s.stateDir, noCache: true }),
        });

        const logged = collectLoggedWrites(s.db, [s.runId], s.preCkpt.eventId, {
          projectRoot: s.projectRoot,
          stateDir: s.stateDir,
          registry: s.registry,
        });
        expect(Boolean(logged.unknownAll)).toBe(c.expectUnknownAll);
        expect(logged.writes.has(hashCanonicalPath(s.appPath))).toBe(true);
        if (c.expectUnknownHookFile) {
          expect(logged.unknownHook?.has(join(s.projectRoot, c.expectUnknownHookFile))).toBe(true);
          expect(logged.unknown.has(join(s.projectRoot, c.expectUnknownHookFile))).toBe(false);
        }

        const userFile = join(s.projectRoot, "user-notes.txt");
        writeFileSync(userFile, "user work\n", "utf8");
        writeFileSync(s.appPath, "user hand edit\n", "utf8");
        const nowSnap = snapshotWorkspace({ rootReal: s.projectRoot, stateDir: s.stateDir, noCache: true });

        const ext = findExternalEdits(s.db, {
          runIds: [s.sess.sessionId, s.runId],
          projectRoot: s.projectRoot,
          stateDir: s.stateDir,
          nowTree: nowSnap.treeRef,
          registry: s.registry,
        });
        expect(ext.paths).toContain("app.txt");
        expect(ext.paths).toContain("user-notes.txt");

        const restored = await restoreSessionToCheckpoint(s.db, s.sess.sessionId, s.preCkpt.checkpointId, {
          projectRoot: s.projectRoot,
          stateDir: s.stateDir,
          registry: s.registry,
        });
        expect(restored?.ok).toBe(false);
        expect(existsSync(userFile)).toBe(true);
        expect(readFileSync(s.appPath, "utf8")).toBe("user hand edit\n");

        if (c.expectReasonSubstring) {
          const rolled = await rollbackToCheckpoint(s.db, s.runId, s.preCkpt.checkpointId, {
            projectRoot: s.projectRoot,
            stateDir: s.stateDir,
            registry: s.registry,
          });
          expect(rolled.ok).toBe(false);
          expect(rolled.reason).toContain(c.expectReasonSubstring);

          const ver = await executeVerifyNode({
            db: s.db,
            runId: s.runId,
            nodeId: "v1",
            spec: { verifierKind: "effects_hash" },
            projectRoot: s.projectRoot,
            registry: s.registry,
            stateDir: s.stateDir,
          });
          expect(ver.passed).toBe(false);
          expect(ver.reason).toContain(c.expectVerifyReasonSubstring ?? c.expectReasonSubstring);

          let rfErr = "";
          try {
            restoreLaterRunWrites({
              db: s.db,
              runId: s.runId,
              manifestRef: s.preCkpt.manifestRef,
              stateDir: s.stateDir,
              registry: s.registry,
            });
          } catch (e) {
            rfErr = e instanceof Error ? e.message : String(e);
          }
          expect(rfErr).toContain(c.expectReasonSubstring);
        }
      } finally {
        s.db.close();
      }
    }
  });

  test("skipped_list_capped and legacy unstored_file with no unknown file set unknownAll and keep known writes", () => {
    for (const reason of ["skipped_list_capped", "unstored_file"] as const) {
      const s = setupSession();
      try {
        writeFileSync(s.appPath, "model edit\n", "utf8");
        logWrite(s.db, s.runId, s.stateDir, s.appPath, sha256Hex("model edit\n"));
        const knownPath = join(s.projectRoot, "known.txt");
        writeFileSync(knownPath, "formatted\n", "utf8");
        appendHookChanged(s.db, s.runId, {
          hook: "fmt",
          hash: "f".repeat(64),
          when: "edit",
          projectRoot: s.projectRoot,
          stateDir: s.stateDir,
          files: [{ path: "known.txt", postSha256: sha256Hex("formatted\n") }],
          incomplete: true,
          incompleteReason: reason,
        });
        createTreeCheckpoint(s.db, s.runId, {
          registry: s.registry,
          label: "POST_EXEC",
          rootReal: s.projectRoot,
          stateDir: s.stateDir,
          snapshot: snapshotWorkspace({ rootReal: s.projectRoot, stateDir: s.stateDir, noCache: true }),
        });

        const logged = collectLoggedWrites(s.db, [s.runId], s.preCkpt.eventId, {
          projectRoot: s.projectRoot,
          stateDir: s.stateDir,
          registry: s.registry,
        });
        expect(logged.unknownAll).toBe(true);
        expect(logged.writes.has(hashCanonicalPath(s.appPath))).toBe(true);

        const userFile = join(s.projectRoot, "user-new.txt");
        writeFileSync(userFile, "keep me\n", "utf8");
        const nowSnap = snapshotWorkspace({ rootReal: s.projectRoot, stateDir: s.stateDir, noCache: true });
        const ext = findExternalEdits(s.db, {
          runIds: [s.sess.sessionId, s.runId],
          projectRoot: s.projectRoot,
          stateDir: s.stateDir,
          nowTree: nowSnap.treeRef,
          registry: s.registry,
        });
        expect(ext.paths).toContain("user-new.txt");
        expect(ext.paths).not.toContain("app.txt");
      } finally {
        s.db.close();
      }
    }
  });

  test("complete hook.changed record still rewinds with no conflict", async () => {
    const s = setupSession();
    try {
      writeFileSync(s.appPath, "model formatted\n", "utf8");
      logWrite(s.db, s.runId, s.stateDir, s.appPath, sha256Hex("model edit\n"));
      appendHookChanged(s.db, s.runId, {
        hook: "fmt",
        hash: "1".repeat(64),
        when: "edit",
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        files: [{ path: "app.txt", postSha256: sha256Hex("model formatted\n") }],
      });
      createTreeCheckpoint(s.db, s.runId, {
        registry: s.registry,
        label: "POST_EXEC",
        rootReal: s.projectRoot,
        stateDir: s.stateDir,
        snapshot: snapshotWorkspace({ rootReal: s.projectRoot, stateDir: s.stateDir, noCache: true }),
      });

      const restored = await restoreSessionToCheckpoint(s.db, s.sess.sessionId, s.preCkpt.checkpointId, {
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        registry: s.registry,
      });
      expect(restored?.ok).toBe(true);
      expect(readFileSync(s.appPath, "utf8")).toBe("initial app\n");
    } finally {
      s.db.close();
    }
  });

  test("handover and recall remain strict on incomplete records and report true reason", () => {
    const s = setupSession();
    try {
      appendEvent(
        s.db,
        s.runId,
        "tool.result",
        {
          nodeId: "n0",
          tool: "read_file",
          effectClass: "read",
          ok: true,
          output: { abs: s.appPath, content: "initial app\n", truncated: false },
        },
        { actor: "tool" },
      );
      const ev = appendHookChanged(s.db, s.runId, {
        hook: "fmt",
        hash: "2".repeat(64),
        when: "settled",
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        files: [],
        incomplete: true,
        incompleteReason: "post_snapshot_failed",
      });
      const parsed = parseHookChangedEvent(ev, { stateDir: s.stateDir })!;
      expect(parsed.incomplete).toBe(true);
      expect(parsed.truncated).toBe(false);

      const seed = buildHandoverSeed(s.db, s.runId, undefined, { stateDir: s.stateDir, projectRoot: s.projectRoot });
      expect(Object.keys(seed.readSet)).toEqual([]);

      const recall = fileFromEvents(
        readRun(s.db, s.runId),
        s.projectRoot,
        "app.txt",
        ev.seq,
        { seq: 0, content: "initial app\n" },
        { stateDir: s.stateDir },
      );
      expect(recall.exact).toBe(false);
      if (!recall.exact) {
        expect(recall.reason).toContain("failed its after-hook snapshot");
      }
    } finally {
      s.db.close();
    }
  });
});
