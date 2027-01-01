import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { loadProgramCredential } from "../src/daemon/auth/program-credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runMcpServeCommand } from "../src/runtime/mcp-serve/command.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;
afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeDir(prefix: string): { base: string; stateDir: string; keyDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  roots.push(base);
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(keyDir, { recursive: true });
  process.env.KOICHI_KEY_DIR = keyDir;
  return { base, stateDir, keyDir };
}

function damagedMessage(path: string): string {
  return `clients.json is damaged: ${path} (`;
}

const ADVICE = "). Restore it from a backup, or move it away and connect your programs again.";

const DAMAGED: [string, string][] = [
  ["empty", ""],
  ["truncated", "["],
  ["object", "{}"],
  ["null", "null"],
  ["array with null", "[null]"],
  ["array with number", "[1]"],
  ["array with string", '["x"]'],
  ["array with array", "[[]]"],
];

describe("damaged clients.json", () => {
  test("ClientStore.load throws one clear error for each damaged form", () => {
    for (const [label, content] of DAMAGED) {
      const d = makeDir("clients-damaged-");
      const clientsJson = join(d.stateDir, "clients.json");
      writeFileSync(clientsJson, content);
      const db = openLog(":memory:");
      try {
        let err: unknown = null;
        try {
          ClientStore.load(d.stateDir, db);
        } catch (e) {
          err = e;
        }
        expect([label, err instanceof Error]).toEqual([label, true]);
        const message = (err as Error).message;
        expect([label, message.startsWith(damagedMessage(clientsJson))]).toEqual([label, true]);
        expect([label, message.endsWith(ADVICE)]).toEqual([label, true]);
        expect([label, message.includes("Restore it from a backup, or move it away and connect your programs again.")]).toEqual([label, true]);
      } finally {
        db.close();
      }
    }
  });

  test("loadProgramCredential and mcp-serve pass on the damaged message, missing file keeps its hint", async () => {
    const d = makeDir("clients-damaged-cred-");
    const clientsJson = join(d.stateDir, "clients.json");
    writeFileSync(clientsJson, "");
    const loaded = await loadProgramCredential(d.stateDir, "prog");
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.startsWith(damagedMessage(clientsJson))).toBe(true);
      expect(loaded.error.endsWith(ADVICE)).toBe(true);
      expect(loaded.error).not.toContain("no connected program");
      expect(loaded.error).not.toContain("koichi connect");
    }
    const err: string[] = [];
    const res = await runMcpServeCommand(["--program", "prog", "--state-dir", d.stateDir], {
      stateDir: d.stateDir,
      io: { stderr: (s) => err.push(s) },
    });
    expect(res.exitCode).toBe(3);
    expect(err.join("")).toContain("clients.json is damaged:");
    expect(err.join("")).not.toContain("koichi connect");

    const missing = makeDir("clients-missing-cred-");
    const absent = await loadProgramCredential(missing.stateDir, "prog");
    expect(absent.ok).toBe(false);
    if (!absent.ok) expect(absent.error).toBe('no connected program named "prog"; run "koichi connect prog"');
  });

  test("moving the damaged file away lets the daemon start and the local user get in again", async () => {
    const d = makeDir("clients-damaged-start-");
    const clientsJson = join(d.stateDir, "clients.json");
    writeFileSync(clientsJson, "");
    const db = openLog(":memory:");
    let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
    let user: Awaited<ReturnType<typeof connectLocal>> | null = null;
    try {
      let startErr: unknown = null;
      try {
        await startDaemon({ catalog: defaultCatalog(), stateDir: d.stateDir, db, pollMs: 10 });
      } catch (e) {
        startErr = e;
      }
      expect(startErr instanceof Error).toBe(true);
      const message = (startErr as Error).message;
      expect(message.startsWith(damagedMessage(clientsJson))).toBe(true);
      expect(message.endsWith(ADVICE)).toBe(true);

      renameSync(clientsJson, join(d.stateDir, "clients.json.damaged"));
      daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: d.stateDir, db, pollMs: 10 });
      user = await connectLocal({ stateDir: d.stateDir }, { name: "test", version: "0", kind: "human" });
      const listed = await user.request<{ clients: { name: string }[] }>("clients.list", {});
      expect(listed.clients.some((c) => c.name === "local")).toBe(true);
    } finally {
      await user?.close().catch(() => undefined);
      await daemon?.close().catch(() => undefined);
      db.close();
    }
  }, 20000);
});
