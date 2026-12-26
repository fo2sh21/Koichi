import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFolderTrusted, trustedFoldersPath } from "../src/config/folder-trust.ts";
import { getHostBootIdentity, PROCESS_START_TOKEN, sha256Hex } from "../src/core/state-dir.ts";
import { withStateLock } from "../src/outside/approvals-lock.ts";
import { SkillAuthoredStore, skillAuthoredPath } from "../src/skills/authored-store.ts";
import { SkillCheckStore, skillChecksPath } from "../src/skills/check-store.ts";
import { SkillSettingsStore, skillSettingsPath } from "../src/skills/settings-store.ts";
import { SKILL_STORES_LOCK_FILE } from "../src/skills/store-file.ts";

const settingsUrl = new URL("../src/skills/settings-store.ts", import.meta.url).href;
const checkUrl = new URL("../src/skills/check-store.ts", import.meta.url).href;
const authoredUrl = new URL("../src/skills/authored-store.ts", import.meta.url).href;
const folderTrustUrl = new URL("../src/config/folder-trust.ts", import.meta.url).href;
const hashUrl = new URL("../src/core/state-dir.ts", import.meta.url).href;

let base: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "skill-stores-lock-"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function runWorker(script: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args]);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function waitForAll(paths: string[], timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && paths.some((p) => !existsSync(p))) {
    await Bun.sleep(5);
  }
}

describe("state lock and skill store locks", () => {
  test("withStateLock uses the given lock file name and busy message", () => {
    const dir = join(base, "custom-lock");
    mkdirSync(dir, { recursive: true });
    const { bootId, bootEpochMs } = getHostBootIdentity();
    writeFileSync(
      join(dir, "custom.lock"),
      JSON.stringify({ pid: process.pid, bootId, bootEpochMs, processStartToken: PROCESS_START_TOKEN, createdAtMs: Date.now() }),
    );
    let err = "";
    try {
      withStateLock(dir, "custom.lock", "custom store is busy", () => "nope");
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    expect(err).toBe("custom store is busy");
  }, 10_000);

  test("all three skill stores share one lock file", () => {
    const dir = join(base, "shared-skill-lock");
    mkdirSync(dir, { recursive: true });
    const { bootId, bootEpochMs } = getHostBootIdentity();
    writeFileSync(
      join(dir, SKILL_STORES_LOCK_FILE),
      JSON.stringify({ pid: process.pid, bootId, bootEpochMs, processStartToken: PROCESS_START_TOKEN, createdAtMs: Date.now() }),
    );
    const person = { clientId: "c1", name: "laptop", kind: "human" as const, scopes: ["admin"] };
    const hash = sha256Hex("x");
    const tryRun = (fn: () => void): string => {
      try {
        fn();
        return "";
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    expect(tryRun(() => new SkillSettingsStore(dir).set({ layer: "user", name: "a" }, { pinned: true }, person))).toContain("skill data is locked");
    expect(tryRun(() => new SkillCheckStore(dir).saveCheck({ hash, outcome: "clean", findings: [], model: "m", at: "2026-01-01T00:00:00.000Z" }))).toContain("skill data is locked");
    expect(tryRun(() => new SkillAuthoredStore(dir).record({ dir: join(base, "s"), hash, runId: "r1", at: "2026-01-01T00:00:00.000Z" }))).toContain("skill data is locked");
    expect(existsSync(skillSettingsPath(dir))).toBe(false);
    expect(existsSync(skillChecksPath(dir))).toBe(false);
    expect(existsSync(skillAuthoredPath(dir))).toBe(false);
  }, 20_000);

  test("two processes saving to skill stores lose nothing", async () => {
    const dir = join(base, "race-skills");
    mkdirSync(dir, { recursive: true });
    const script = join(base, "worker-skills.ts");
    writeFileSync(
      script,
      `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [stateDir, prefix, goFile, readyFile] = process.argv.slice(2);
const { SkillSettingsStore } = await import(${JSON.stringify(settingsUrl)});
const { SkillCheckStore } = await import(${JSON.stringify(checkUrl)});
const { SkillAuthoredStore } = await import(${JSON.stringify(authoredUrl)});
const { sha256Hex } = await import(${JSON.stringify(hashUrl)});
const settings = new SkillSettingsStore(stateDir);
const checks = new SkillCheckStore(stateDir);
const authored = new SkillAuthoredStore(stateDir);
const person = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
writeFileSync(readyFile, "1");
while (!existsSync(goFile)) {}
for (let i = 0; i < 30; i++) {
  const name = prefix + "-" + i;
  const h = sha256Hex(name);
  settings.set({ layer: "user", name }, { pinned: true }, person);
  checks.saveCheck({ hash: h, outcome: "clean", findings: [], model: "m", at: "2026-01-01T00:00:00.000Z" });
  authored.record({ dir: join(stateDir, name), hash: h, runId: "r1", at: "2026-01-01T00:00:00.000Z" });
}
`,
    );
    const goFile = join(base, "go-skills");
    const readyA = join(base, "ready-skills-a");
    const readyB = join(base, "ready-skills-b");
    const p1 = runWorker(script, [dir, "a", goFile, readyA]);
    const p2 = runWorker(script, [dir, "b", goFile, readyB]);
    await waitForAll([readyA, readyB]);
    writeFileSync(goFile, "1");
    expect(await Promise.all([p1, p2])).toEqual([0, 0]);
    expect(new SkillSettingsStore(dir).list().length).toBe(60);
    const checks = JSON.parse(readFileSync(skillChecksPath(dir), "utf8")) as { checks: unknown[] };
    expect(checks.checks.length).toBe(60);
    const authored = JSON.parse(readFileSync(skillAuthoredPath(dir), "utf8")) as { records: unknown[] };
    expect(authored.records.length).toBe(60);
  }, 20_000);

  test("two processes trusting folders at the same time lose nothing", async () => {
    const dir = join(base, "race-trust");
    const projectsRoot = join(base, "projects");
    mkdirSync(dir, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    const folders: string[] = [];
    for (const prefix of ["a", "b"]) {
      for (let i = 0; i < 20; i++) {
        const folder = join(projectsRoot, `${prefix}-${i}`);
        mkdirSync(folder, { recursive: true });
        folders.push(folder);
      }
    }
    const script = join(base, "worker-trust.ts");
    writeFileSync(
      script,
      `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [stateDir, projectsRoot, prefix, goFile, readyFile] = process.argv.slice(2);
const { trustFolder } = await import(${JSON.stringify(folderTrustUrl)});
writeFileSync(readyFile, "1");
while (!existsSync(goFile)) {}
for (let i = 0; i < 20; i++) trustFolder(stateDir, join(projectsRoot, prefix + "-" + i));
`,
    );
    const goFile = join(base, "go-trust");
    const readyA = join(base, "ready-trust-a");
    const readyB = join(base, "ready-trust-b");
    const p1 = runWorker(script, [dir, projectsRoot, "a", goFile, readyA]);
    const p2 = runWorker(script, [dir, projectsRoot, "b", goFile, readyB]);
    await waitForAll([readyA, readyB]);
    writeFileSync(goFile, "1");
    expect(await Promise.all([p1, p2])).toEqual([0, 0]);
    for (const folder of folders) expect(isFolderTrusted(dir, folder)).toBe(true);
    const stored = JSON.parse(readFileSync(trustedFoldersPath(dir), "utf8")) as Record<string, unknown>;
    expect(Object.keys(stored).length).toBe(40);
  }, 20_000);
});
