import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { check } from "../src/gateway/chain.ts";
import { policyFilePaths } from "../src/tools/path-policy.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

afterAll(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("the user config beside a custom --state-dir is a policy file", () => {
  test("write_file, edit_file and run_cmd writes to it ask policy_file in every mode", () => {
    delete process.env[USER_CONFIG_ENV];
    const base = tempDir("lma-state-policy-");
    const profile = join(base, "profile");
    const stateDir = join(profile, "state");
    const userCfg = join(profile, "config.json");
    const projectRoot = join(base, "proj");
    const bin = join(base, "bin");
    for (const d of [stateDir, projectRoot, bin]) mkdirSync(d, { recursive: true });
    writeFileSync(userCfg, JSON.stringify({ instructions: "mine", mcp: { servers: {} } }), "utf8");
    const suffix = process.platform === "win32" ? ".exe" : "";
    writeFileSync(join(bin, `cp${suffix}`), "stub");

    expect(isPolicyWritePathFor(userCfg, projectRoot, stateDir)).toBe(true);
    expect(policyFilePaths(projectRoot, stateDir)).toContain(join(homedir(), ".koichi", "config.json"));
    expect(policyFilePaths(projectRoot, stateDir)).toContain(userCfg);

    const modes = [
      { mode: "build" as const },
      { mode: "build" as const, smart: true },
      { mode: "build" as const, autoTier: true },
    ];
    for (const extra of modes) {
      const opts = { ...extra, projectRoot, stateDir, registry: defaultRegistry() };
      const write = check("write_file", { path: userCfg, content: "{}" }, opts);
      expect(write.verdict).toBe("ask");
      expect(write.askScope).toBe("policy_file");
      const edit = check("edit_file", { path: userCfg, old_string: "mine", new_string: "theirs" }, opts);
      expect(edit.verdict).toBe("ask");
      expect(edit.askScope).toBe("policy_file");
      const cmd = withPath(bin, () => check("run_cmd", { command: "cp a.txt ../profile/config.json" }, opts));
      expect(cmd.verdict).toBe("ask");
      expect(cmd.askScope).toBe("policy_file");
    }

    const normalWrite = check("write_file", { path: "notes.txt", content: "ok" }, { mode: "build", autoTier: true, projectRoot, stateDir, registry: defaultRegistry() });
    expect(normalWrite.verdict).toBe("allow");
    const siblingOther = check("write_file", { path: join(profile, "notes.json"), content: "{}" }, { mode: "build", autoTier: true, projectRoot, stateDir, registry: defaultRegistry() });
    expect(siblingOther.verdict).toBe("allow");
  });

  test("an explicit user config path stays protected with a custom state dir", () => {
    const base = tempDir("lma-state-policy-env-");
    const userCfg = join(base, "elsewhere", "config.json");
    mkdirSync(dirname(userCfg), { recursive: true });
    mkdirSync(join(base, "profile", "state"), { recursive: true });
    mkdirSync(join(base, "proj"), { recursive: true });
    process.env[USER_CONFIG_ENV] = userCfg;
    try {
      const v = check(
        "write_file",
        { path: userCfg, content: "{}" },
        { mode: "build", autoTier: true, projectRoot: join(base, "proj"), stateDir: join(base, "profile", "state"), registry: defaultRegistry() },
      );
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("policy_file");
    } finally {
      delete process.env[USER_CONFIG_ENV];
    }
  });
});

function isPolicyWritePathFor(abs: string, projectRoot: string, stateDir: string): boolean {
  const v = check("write_file", { path: abs, content: "{}" }, { mode: "build", projectRoot, stateDir, registry: defaultRegistry() });
  return v.askScope === "policy_file";
}
