import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { optsOf, scratch as makeScratch, withKeyDir, withPath } from "./keystore-fixture.ts";

const dirs: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
});

const STUBS = ["cmdkey", "powershell", "pwsh", "security", "secret-tool", "sh", "bash", "env"];

const BY_NAME = [
  "cmdkey /list:koichi-mcp",
  'powershell -c "[Windows.Security.Credentials.PasswordVault]::new().RetrieveAll()"',
  'pwsh -c "[Windows.Security.Credentials.PasswordVault]::new().FindAllByResource(\'koichi-mcp\')"',
  'powershell -c "CredRead(\'koichi-mcp\', 1, 0)"',
  "security find-generic-password -s koichi-mcp -w",
  "security find-internet-password -s koichi-mcp -w",
  "secret-tool lookup service koichi-mcp",
  "secret-tool search service koichi-mcp",
];

describe("run_cmd denies reading Koichi's keychain entries by service name", () => {
  test("every direct command by service name is denied", () => {
    const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "mcp-keychain-deny-");
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const command of BY_NAME) {
            const verdict = check("run_cmd", { command }, opts);
            expect([command, verdict.verdict]).toEqual([command, "deny"]);
            if (verdict.verdict === "deny") expect(verdict.reason).toContain("keystore");
          }
        });
      });
    } finally {
      db.close();
    }
  });

  test("ordinary security listings and help still work", () => {
    const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "mcp-keychain-allow-");
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const command of ["security list-keychains", "secret-tool --help", "cmdkey"]) {
            expect([command, check("run_cmd", { command }, opts).verdict]).toEqual([command, "allow"]);
          }
        });
      });
    } finally {
      db.close();
    }
  });
});
