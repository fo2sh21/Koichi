import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { USER_CONFIG_ENV } from "../../src/core/app-name.ts";
import { openLog, startRun } from "../../src/core/event-log.ts";
import type { SqlDb as Database } from "../../src/core/sqlite.ts";
import { localConfigPath, projectConfigPath } from "../../src/config/operator.ts";
import { check, type CheckOptions } from "../../src/gateway/chain.ts";
import { recordGrant } from "../../src/gateway/grants.ts";
import { mergePermissions } from "../../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../../src/gateway/permissions/table.ts";
import { policyFilePath } from "../../src/gateway/policy.ts";
import { effectivePermMode } from "../../src/gateway/permissions/apply.ts";
import type { ToolDef } from "../../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const registry = defaultRegistry();

interface Ctx {
  root: string;
  ext: string;
  stateDir: string;
}

function setup(): Ctx {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-permover-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(root, "a.txt"), "a");
  return { root, ext, stateDir: join(base, "state") };
}

function optsFor(ctx: Ctx, mode: "plan" | "build", over?: Partial<CheckOptions>): CheckOptions {
  return {
    mode,
    projectRoot: ctx.root,
    stateDir: ctx.stateDir,
    registry,
    outsideRootPolicy: { allowedRoots: [ctx.ext] },
    ...over,
  };
}

function withUserConfig(path: string, fn: () => void): void {
  const prev = process.env[USER_CONFIG_ENV];
  process.env[USER_CONFIG_ENV] = path;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env[USER_CONFIG_ENV];
    else process.env[USER_CONFIG_ENV] = prev;
  }
}

describe("permissions table override", () => {
  test("plan.writeProject=allow lets a plan write through with the table auto-approval", () => {
    const ctx = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { plan: { writeProject: "allow" } }, undefined);
    const v = check("write_file", { path: "new.txt", content: "x" }, optsFor(ctx, "plan", { permissions: merged }));
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("permissions:plan.writeProject");
    expect(v.permission).toEqual({ mode: "plan", category: "writeProject", value: "allow", source: "global" });
  });

  test("plan.writeProject=ask asks in plan; an outside write stays denied", () => {
    const ctx = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { plan: { writeProject: "ask" } }, undefined);
    const v = check("write_file", { path: "new.txt", content: "x" }, optsFor(ctx, "plan", { permissions: merged }));
    expect(v.verdict).toBe("ask");
    expect(v.permission).toEqual({ mode: "plan", category: "writeProject", value: "ask", source: "global" });
    const out = join(realpathSync(mkdtempSync(join(tmpdir(), "perm-out-"))), "o.txt");
    dirs.push(dirname(out));
    const o = check("write_file", { path: out, content: "x" }, optsFor(ctx, "plan", { permissions: merged }));
    expect(o.verdict).toBe("deny");
  });

  test("build.writeProject=ask asks, and a run grant then satisfies it", () => {
    const ctx = setup();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const merged = mergePermissions(DEFAULT_TABLE, { build: { writeProject: "ask" } }, undefined);
      const args = { path: "new.txt", content: "x" };
      const asked = check("write_file", args, optsFor(ctx, "build", { db, runId: "r", permissions: merged }));
      expect(asked.verdict).toBe("ask");
      expect(asked.askScope).toBe("always_ask_class");
      expect(asked.reason).toBe("permissions: build.writeProject is ask (global)");
      expect(asked.permission).toEqual({ mode: "build", category: "writeProject", value: "ask", source: "global" });
      const ev = recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: registry.version },
        "user",
      );
      const allowed = check("write_file", args, optsFor(ctx, "build", { db, runId: "r", permissions: merged }));
      expect(allowed.verdict).toBe("allow");
      expect(allowed.grantEventId).toBe(ev.id);
      expect(allowed.permission).toEqual({ mode: "build", category: "writeProject", value: "ask", source: "global" });
    } finally {
      db.close();
    }
  });

  test("build.writeProject=ask asks, and a human answer allows it", () => {
    const ctx = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { build: { writeProject: "ask" } }, undefined);
    const v = check(
      "write_file",
      { path: "new.txt", content: "x" },
      optsFor(ctx, "build", { humanApprovalId: "h1", permissions: merged }),
    );
    expect(v.verdict).toBe("allow");
  });

  test("build.network=deny denies a network call the chain would ask for", () => {
    const ctx = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { build: { network: "deny" } }, undefined);
    const v = check("run_cmd", { command: "curl https://example.invalid" }, optsFor(ctx, "build", { permissions: merged }));
    expect(v.verdict).toBe("deny");
    expect(v.reason).toBe("permissions: build.network is deny (global)");
    expect(v.permission).toEqual({ mode: "build", category: "network", value: "deny", source: "global" });
  });

  test("build.network=allow allows a network call with the table auto-approval", () => {
    const ctx = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { build: { network: "allow" } }, undefined);
    const v = check("run_cmd", { command: "curl https://example.invalid" }, optsFor(ctx, "build", { permissions: merged }));
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("permissions:build.network");
    expect(v.permission).toEqual({ mode: "build", category: "network", value: "allow", source: "global" });
  });

  test("a project value overrides the global value and reports its source", () => {
    const ctx = setup();
    const merged = mergePermissions(
      DEFAULT_TABLE,
      { build: { network: "deny" } },
      { build: { network: "allow" } },
    );
    const v = check("run_cmd", { command: "curl https://example.invalid" }, optsFor(ctx, "build", { permissions: merged }));
    expect(v.verdict).toBe("allow");
    expect(v.permission).toEqual({ mode: "build", category: "network", value: "allow", source: "project" });
  });

  test("review behaves as ask", () => {
    const ctx = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { build: { writeProject: "review" } }, undefined);
    const v = check("write_file", { path: "r.txt", content: "x" }, optsFor(ctx, "build", { permissions: merged }));
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("always_ask_class");
    expect(v.reason).toBe("permissions: build.writeProject is review (global)");
    expect(v.permission?.value).toBe("review");
  });

  test("the auto tier reads the auto row", () => {
    expect(effectivePermMode("build", true)).toBe("auto");
    expect(effectivePermMode("build", false)).toBe("build");
    const ctx = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { auto: { network: "deny" } }, undefined);
    const v = check("run_cmd", { command: "curl https://example.invalid" }, optsFor(ctx, "build", { autoTier: true, permissions: merged }));
    expect(v.verdict).toBe("deny");
    expect(v.permission).toEqual({ mode: "auto", category: "network", value: "deny", source: "global" });
  });

  test("an allow-everything build table still hits the read-before-write floor", () => {
    const ctx = setup();
    const merged = mergePermissions(
      DEFAULT_TABLE,
      {
        build: {
          readProject: "allow",
          writeProject: "allow",
          irreversible: "allow",
          readOutside: "allow",
          writeOutside: "allow",
          cmdReadOnly: "allow",
          cmd: "allow",
          cmdRisky: "allow",
          network: "allow",
          publish: "allow",
          system: "allow",
          harnessConfig: "allow",
        },
      },
      undefined,
    );
    const v = check(
      "edit_file",
      { path: "a.txt", edits: [{ old: "a", new: "b" }] },
      optsFor(ctx, "build", { readSet: {}, permissions: merged }),
    );
    expect(v.verdict).toBe("deny");
    expect(v.permission).toBeUndefined();
  });

  test("the early plan shortcut yields to a plan allow for a classify-less tool", () => {
    const ctx = setup();
    const stub: ToolDef = {
      name: "planstub",
      description: "classify-less write stub",
      inputSchema: z.strictObject({}),
      schemaVersion: 1,
      tier: "spawn",
      effectClass: "file_write",
      validate: () => null,
      run: () => "stub-output",
    };
    const stubRegistry = createRegistry([stub]);
    const merged = mergePermissions(DEFAULT_TABLE, { plan: { writeProject: "allow" } }, undefined);
    const v = check(
      "planstub",
      {},
      { ...optsFor(ctx, "plan", { permissions: merged }), registry: stubRegistry },
    );
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("permissions:plan.writeProject");
  });
});

describe("policy files are human-only", () => {
  test("a project policy write asks with the policy_file scope", () => {
    const ctx = setup();
    const v = check("write_file", { path: ".koichi/policy.json", content: "{}" }, optsFor(ctx, "build"));
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("policy_file");
  });

  test("policy writes ask in the auto tier and under an allow-everything table", () => {
    const ctx = setup();
    const merged = mergePermissions(
      DEFAULT_TABLE,
      {
        build: {
          readProject: "allow",
          writeProject: "allow",
          irreversible: "allow",
          readOutside: "allow",
          writeOutside: "allow",
          cmdReadOnly: "allow",
          cmd: "allow",
          cmdRisky: "allow",
          network: "allow",
          publish: "allow",
          system: "allow",
          harnessConfig: "allow",
        },
      },
      undefined,
    );
    const auto = check(
      "write_file",
      { path: ".koichi/policy.json", content: "{}" },
      optsFor(ctx, "build", { autoTier: true, permissions: merged }),
    );
    expect(auto.verdict).toBe("ask");
    expect(auto.askScope).toBe("policy_file");
  });

  test("approvals, auto tier and grants never satisfy a policy ask; a human answer does", () => {
    const ctx = setup();
    const args = { path: ".koichi/policy.json", content: "{}" };
    const db: Database = openLog(":memory:");
    startRun(db, "r");
    try {
      expect(check("write_file", args, optsFor(ctx, "build", { approvalsAllow: ["write_file"] })).verdict).toBe("ask");
      expect(check("write_file", args, optsFor(ctx, "build", { autoTier: true })).verdict).toBe("ask");
      recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: registry.version },
        "user",
      );
      const granted = check("write_file", args, optsFor(ctx, "build", { db, runId: "r" }));
      expect(granted.verdict).toBe("ask");
      expect(granted.askScope).toBe("policy_file");
      const human = check("write_file", args, optsFor(ctx, "build", { humanApprovalId: "h1" }));
      expect(human.verdict).toBe("allow");
    } finally {
      db.close();
    }
  });

  test("delete, move and run_cmd write targets are covered; reads still deny", () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, ".koichi"), { recursive: true });
    writeFileSync(policyFilePath(ctx.root), "{}\n");
    const del = check("delete_path", { path: ".koichi/policy.json" }, optsFor(ctx, "build"));
    expect(del.verdict).toBe("ask");
    expect(del.askScope).toBe("policy_file");
    writeFileSync(join(ctx.root, "d.txt"), "d\n");
    const moved = check(
      "move_path",
      { from: ".koichi/policy.json", to: "d.txt", overwrite: true },
      optsFor(ctx, "build"),
    );
    expect(moved.verdict).toBe("ask");
    expect(moved.askScope).toBe("policy_file");
    for (const p of [projectConfigPath(ctx.root), localConfigPath(ctx.root)]) {
      const v = check("write_file", { path: p, content: "{}" }, optsFor(ctx, "build"));
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("policy_file");
    }
    const cmd = check(
      "run_cmd",
      { command: "git diff --output=.koichi/policy.json" },
      optsFor(ctx, "build"),
    );
    expect(cmd.verdict).toBe("ask");
    expect(cmd.askScope).toBe("policy_file");
    const read = check("read_file", { path: ".koichi/policy.json" }, optsFor(ctx, "build"));
    expect(read.verdict).toBe("deny");
    const cat = check("run_cmd", { command: "cat .koichi/policy.json" }, optsFor(ctx, "build"));
    expect(cat.verdict).toBe("deny");
  });

  test("a write to the user config asks with the policy_file scope", () => {
    const ctx = setup();
    const userFile = join(ctx.ext, "config.json");
    writeFileSync(userFile, "{}\n");
    withUserConfig(userFile, () => {
      const v = check("write_file", { path: userFile, content: "{}" }, optsFor(ctx, "build"));
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("policy_file");
    });
  });
});
