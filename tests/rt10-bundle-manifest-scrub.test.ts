import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { buildSessionBundle } from "../src/runtime/bundle/export.ts";
import { readZip } from "../src/runtime/bundle/zip.ts";

describe("#443 bundle export manifest scrubbing", () => {
  test("scrubs secret object keys and secret-named fields while keeping projectRootReal and benign keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt10-bundle-manifest-"));
    const db = openLog(join(dir, "events.db"));
    try {
      const store = new SessionStore(db);
      const sess = store.create({ projectRoot: dir, mode: "build" });
      const fieldSecret = ["Plain", "Manifest", "Secret", "987654"].join("_");
      const keySecret = ["sk-", "proj-", "KEYSEC123456789"].join("");
      const manifestRef = writeManifest(dir, {
        projectRootReal: dir,
        api_key: fieldSecret,
        [keySecret]: "val",
        nested: { password: fieldSecret, benign: "kept" },
        list: [{ authorization: fieldSecret, note: "kept-too" }],
        ordinary_key: "ordinary value",
      });
      appendEvent(db, sess.sessionId, "checkpoint.created", { manifestRef }, { actor: "kernel" });

      const { zip } = buildSessionBundle(db, dir, sess.sessionId);
      const manifestsJson = readZip(zip, 100).get("manifests.json")?.toString("utf8") ?? "";
      expect(manifestsJson).not.toContain(keySecret);
      expect(manifestsJson).not.toContain(fieldSecret);

      const manifests = JSON.parse(manifestsJson) as Record<string, string>;
      const manifest = JSON.parse(Object.values(manifests)[0]!) as Record<string, unknown>;
      expect(manifest["projectRootReal"]).toBe(dir);
      expect(manifest["api_key"]).toBe("[REDACTED]");
      expect(manifest["ordinary_key"]).toBe("ordinary value");
      expect(manifest["nested"]).toEqual({ password: "[REDACTED]", benign: "kept" });
      expect(manifest["list"]).toEqual([{ authorization: "[REDACTED]", note: "kept-too" }]);
      expect(Object.keys(manifest)).not.toContain(keySecret);
      expect(Object.keys(manifest).some((k) => k.includes("REDACTED"))).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
