import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { isSecretPath } from "../src/tools/path-policy.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const savedKeyDir = process.env.KOICHI_KEY_DIR;
const made: string[] = [];

afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-program-key-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  for (const d of [root, stateDir, keyDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "a.txt"), "a\n");
  const clientsJson = join(stateDir, "clients.json");
  writeFileSync(clientsJson, "[]");
  const programKey = join(keyDir, "program-client123");
  writeFileSync(programKey, "stored");
  const fwd = (p: string) => p.replace(/\\/g, "/");
  return { base, root, stateDir, keyDir, clientsJson, programKey, fwd };
}

const MODES = [
  { mode: "build" as const },
  { mode: "build" as const, smart: true },
  { mode: "build" as const, autoTier: true },
  { mode: "plan" as const },
];

function verdict(root: string, stateDir: string, tool: string, args: unknown, extra: (typeof MODES)[number]) {
  return check(tool, args, { ...extra, projectRoot: root, stateDir, registry: defaultRegistry() } as never);
}

describe("program keys and clients.json stay unreachable", () => {
  test("a program key in the file key store is a secret path and tools refuse it", () => {
    const { root, stateDir, keyDir, programKey, fwd } = scratch();
    process.env.KOICHI_KEY_DIR = keyDir;
    try {
      expect(isSecretPath(programKey, stateDir)).toBe(true);
      for (const extra of MODES) {
        expect(verdict(root, stateDir, "read_file", { path: programKey }, extra).verdict).toBe("deny");
        expect(verdict(root, stateDir, "write_file", { path: programKey, content: "x" }, extra).verdict).toBe("deny");
        for (const command of [
          `cat '${fwd(programKey)}'`,
          `sh -c "cat '${fwd(programKey)}'"`,
          `sh -c "echo x > '${fwd(programKey)}'"`,
          `powershell -c "Get-Content ${programKey}"`,
        ]) {
          const v = verdict(root, stateDir, "run_cmd", { command }, extra);
          expect([command, v.verdict]).toEqual([command, "deny"]);
        }
      }
      expect(() => writeFileTool.run({ path: programKey, content: "x" }, { projectRoot: root, stateDir })).toThrow();
    } finally {
      if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
      else process.env.KOICHI_KEY_DIR = savedKeyDir;
    }
  });

  test("OS key store reads for a program name are denied", () => {
    const { root, stateDir } = scratch();
    for (const command of [
      "secret-tool lookup service program-client123",
      'powershell -c "Get-StoredCredential -Target program-client123"',
      "security find-generic-password -s koichi -a program-client123",
    ]) {
      const v = verdict(root, stateDir, "run_cmd", { command }, { mode: "build" });
      expect([command, v.verdict]).toEqual([command, "deny"]);
      if (v.verdict === "deny") expect(v.reason).toContain("keystore");
    }
  });

  test("no tool can overwrite clients.json in any mode", () => {
    const { root, stateDir, clientsJson } = scratch();
    for (const extra of MODES) {
      const cases: Array<[string, unknown]> = [
        ["write_file", { path: clientsJson, content: "[]" }],
        ["edit_file", { path: clientsJson, old_string: "[]", new_string: "[1]" }],
        ["delete_path", { path: clientsJson }],
        ["move_path", { from: join(root, "a.txt"), to: clientsJson }],
      ];
      for (const [tool, args] of cases) {
        expect([JSON.stringify(extra), tool, verdict(root, stateDir, tool, args, extra).verdict]).toEqual([
          JSON.stringify(extra),
          tool,
          "deny",
        ]);
      }
      expect(() => writeFileTool.run({ path: clientsJson, content: "[]" }, { projectRoot: root, stateDir })).toThrow();
    }
  });

  test("no run_cmd shell form can redirect or copy into clients.json in any mode", () => {
    const { root, stateDir, clientsJson, fwd } = scratch();
    const p = fwd(clientsJson);
    const commands = [
      `cp a.txt '${p}'`,
      `sh -c "echo x > '${p}'"`,
      `bash -c "echo x > '${p}'"`,
      `sh -c "cp a.txt '${p}'"`,
      `sh -c "tee '${p}' < a.txt"`,
      `cmd /c "echo x > ${clientsJson}"`,
      `cmd /c "copy a.txt ${clientsJson}"`,
      `powershell -c "echo x > ${clientsJson}"`,
      `powershell -c "Set-Content -Path ${clientsJson} -Value x"`,
    ];
    for (const extra of MODES) {
      for (const command of commands) {
        const v = verdict(root, stateDir, "run_cmd", { command }, extra);
        expect([command, v.verdict]).toEqual([command, "deny"]);
        if (v.verdict === "deny" && extra.mode !== "plan") expect([command, v.reason]).toEqual([command, "secret path refused"]);
      }
    }
  });
});
