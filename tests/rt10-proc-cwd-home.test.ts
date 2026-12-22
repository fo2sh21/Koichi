import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BG_PROCESSES_FILE, listDetachedProcesses, removeDetachedRecord, saveDetachedRecords } from "../src/tools/run_cmd/bg-store.ts";

describe("detached process cwd storage", () => {
  test("secret in cwd is scrubbed on disk and home paths round-trip on read", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt10-proc-cwd-"));
    try {
      const secret = ["sk-", "proj-", "CWDSECRET987654321"].join("");
      const homeCwd = join(homedir(), "proj", "sub");
      saveDetachedRecords(dir, [
        {
          handle: "bg-secret",
          pid: 999998,
          runId: "run-1",
          background: "detached",
          command: "echo ok",
          cwd: join(dir, secret),
          startedAtMs: Date.now(),
          image: "bun.exe",
        },
        {
          handle: "bg-home",
          pid: 999999,
          runId: "run-1",
          background: "detached",
          command: "echo home",
          cwd: homeCwd,
          startedAtMs: Date.now(),
          image: "bun.exe",
        },
      ]);
      const raw = readFileSync(join(dir, BG_PROCESSES_FILE), "utf8");
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain(homedir());
      const back = listDetachedProcesses(dir);
      expect(back.find((r) => r.handle === "bg-secret")?.cwd).toContain("[REDACTED:VALUE]");
      expect(back.find((r) => r.handle === "bg-home")?.cwd).toBe(homeCwd);
      removeDetachedRecord(dir, "bg-secret");
      expect(listDetachedProcesses(dir).map((r) => r.handle)).toEqual(["bg-home"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
