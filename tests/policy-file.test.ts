import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { APP_DIR } from "../src/core/app-name.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { argHash, recordGrant } from "../src/gateway/grants.ts";
import { approvePolicy, loadProjectPolicy, policyStorePath, readPolicyFile } from "../src/gateway/policy.ts";
import type { Classification, ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-policy-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  mkdirSync(join(root, APP_DIR), { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, ext, stateDir };
}

function policyPath(root: string): string {
  return join(root, APP_DIR, "policy.json");
}

function writePolicy(root: string, value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  writeFileSync(policyPath(root), text);
  return text;
}

const VALID = { version: 1, grants: [{ tool: "write_file", grantKey: "write_file" }] };

describe("readPolicyFile", () => {
  test("missing file reports missing", () => {
    const { root } = setup("missing");
    expect(readPolicyFile(root)).toEqual({ status: "missing" });
  });

  test("valid file reports ok with sha256 over the exact bytes", () => {
    const { root } = setup("valid");
    const text = writePolicy(root, VALID);
    const read = readPolicyFile(root);
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.text).toBe(text);
    expect(read.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(read.grants).toEqual(VALID.grants);
  });

  test("unknown top-level key, wrong version and malformed entry are invalid", () => {
    const { root } = setup("invalid");
    writePolicy(root, { version: 1, grants: [], extra: true });
    expect(readPolicyFile(root).status).toBe("invalid");
    writePolicy(root, { version: 2, grants: [] });
    const wrongVersion = readPolicyFile(root);
    expect(wrongVersion.status).toBe("invalid");
    writePolicy(root, { version: 1, grants: [{ tool: "write_file" }] });
    expect(readPolicyFile(root).status).toBe("invalid");
    writePolicy(root, "[not json");
    const badJson = readPolicyFile(root);
    expect(badJson.status).toBe("invalid");
    if (badJson.status === "invalid") expect(badJson.reason).toContain("invalid JSON");
  });

  test("unknown grant key is invalid", () => {
    const { root } = setup("grant-key");
    writePolicy(root, { version: 1, grants: [{ tool: "write_file", grantKey: "write_file", scope: "run" }] });
    const read = readPolicyFile(root);
    expect(read.status).toBe("invalid");
    if (read.status === "invalid") expect(read.reason).toContain('unknown key "scope"');
  });

  test("a symlinked policy file is invalid", () => {
    const { root } = setup("symlink");
    const targetBase = join(tmpdir(), `lma-policy-target-${process.pid}-${Date.now()}`);
    dirs.push(targetBase);
    mkdirSync(targetBase, { recursive: true });
    const target = join(targetBase, "policy.json");
    writeFileSync(target, JSON.stringify(VALID));
    try {
      symlinkSync(target, policyPath(root));
    } catch {
      return;
    }
    const read = readPolicyFile(root);
    expect(read.status).toBe("invalid");
  });
});

describe("loadProjectPolicy approvals", () => {
  test("unapproved, then approved, then changed reads ignored", () => {
    const { root, stateDir } = setup("approve");
    writePolicy(root, VALID);
    const version = defaultRegistry().version;
    const unapproved = loadProjectPolicy(stateDir, root, version);
    expect(unapproved.status).toBe("ignored");
    if (unapproved.status === "ignored") expect(unapproved.reason).toBe("not approved");
    const approved = approvePolicy(stateDir, root, version);
    expect(approved.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(approved.grants).toEqual(VALID.grants);
    const loaded = loadProjectPolicy(stateDir, root, version);
    expect(loaded.status).toBe("approved");
    writeFileSync(policyPath(root), `${JSON.stringify(VALID)} `);
    const changed = loadProjectPolicy(stateDir, root, version);
    expect(changed.status).toBe("ignored");
    if (changed.status === "ignored") expect(changed.reason).toBe("changed since approval");
  });

  test("loading under another registry version is ignored as registry changed", () => {
    const { root, stateDir } = setup("registry");
    writePolicy(root, VALID);
    approvePolicy(stateDir, root, "v-a");
    const loaded = loadProjectPolicy(stateDir, root, "v-b");
    expect(loaded.status).toBe("ignored");
    if (loaded.status === "ignored") expect(loaded.reason).toBe("registry changed since approval");
  });

  test("an invalid file is ignored as invalid", () => {
    const { root, stateDir } = setup("invalid-load");
    writePolicy(root, { version: 1, grants: "nope" });
    const loaded = loadProjectPolicy(stateDir, root, defaultRegistry().version);
    expect(loaded.status).toBe("ignored");
    if (loaded.status === "ignored") expect(loaded.reason).toContain("invalid policy file");
  });

  test("the store lives in the state dir and a sibling project is not approved", () => {
    const { root, stateDir } = setup("sibling");
    writePolicy(root, VALID);
    approvePolicy(stateDir, root, defaultRegistry().version);
    expect(existsSync(policyStorePath(stateDir))).toBe(true);
    expect(existsSync(join(root, APP_DIR, "policy-approvals.json"))).toBe(false);
    const other = join(tmpdir(), `lma-policy-other-${process.pid}-${Date.now()}`);
    dirs.push(other);
    const otherRoot = join(other, "proj");
    mkdirSync(join(otherRoot, APP_DIR), { recursive: true });
    writeFileSync(join(otherRoot, APP_DIR, "policy.json"), JSON.stringify(VALID));
    const loaded = loadProjectPolicy(stateDir, otherRoot, defaultRegistry().version);
    expect(loaded.status).toBe("ignored");
    if (loaded.status === "ignored") expect(loaded.reason).toBe("not approved");
  });
});

let stubSeq = 0;
function stubDef(partial: Partial<ToolDef> & { name: string }): ToolDef {
  stubSeq += 1;
  return {
    description: `policy stub ${stubSeq}`,
    inputSchema: z.strictObject({}),
    schemaVersion: 1,
    tier: "read",
    validate: () => null,
    run: () => "stub-output",
    ...partial,
  };
}

const baseClassification: Classification = {
  effectClass: "file_write",
  readOnly: false,
  grantKey: "stub-key",
  outsideWrite: false,
  runsProjectCode: false,
};

describe("project grants in check()", () => {
  test("a project grant allows an outside-root write with policyGrant and no grantEventId", () => {
    const { root, ext } = setup("check-allow");
    const args = { path: join(ext, "note.txt"), content: "hello" };
    const sha = "0".repeat(64);
    const base = {
      mode: "build" as const,
      registry: defaultRegistry(),
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
    };
    expect(check("write_file", args, base).verdict).toBe("ask");
    const withGrant = check("write_file", args, {
      ...base,
      projectGrants: { sha256: sha, grants: [{ tool: "other", grantKey: "write_file" }] },
    });
    expect(withGrant.verdict).toBe("allow");
    expect(withGrant.policyGrant).toEqual({ sha256: sha, index: 0 });
    expect(withGrant.grantEventId).toBeUndefined();
  });

  test("a grant with a different argHash does not match", () => {
    const { root, ext } = setup("arghash");
    const same = { path: join(ext, "note.txt"), content: "hello" };
    const other = { path: join(ext, "note.txt"), content: "different" };
    const sha = "0".repeat(64);
    const opts = {
      mode: "build" as const,
      registry: defaultRegistry(),
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      projectGrants: { sha256: sha, grants: [{ tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", same) }] },
    };
    expect(check("write_file", same, opts).verdict).toBe("allow");
    expect(check("write_file", other, opts).verdict).toBe("ask");
  });

  test("outsideWrite needs an argHash grant and runsProjectCode needs taint", () => {
    const { root, ext } = setup("flags");
    const ow = stubDef({
      name: "owrite",
      tier: "write",
      effectClass: "file_write",
      paths: ["path"],
      inputSchema: z.strictObject({ path: z.string() }),
      classify: () => ({ ...baseClassification, grantKey: "owrite-key", outsideWrite: true }),
      classifyRange: ["file_write"],
    });
    const coderun = stubDef({
      name: "coderun",
      tier: "write",
      effectClass: "file_write",
      paths: ["path"],
      inputSchema: z.strictObject({ path: z.string() }),
      classify: () => ({ ...baseClassification, grantKey: "coderun-key", runsProjectCode: true }),
      classifyRange: ["file_write"],
    });
    const registry = createRegistry([ow, coderun]);
    const args = { path: join(ext, "note.txt") };
    const base = { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, registry };
    const sha = "0".repeat(64);
    expect(check("owrite", args, { ...base, projectGrants: { sha256: sha, grants: [{ tool: "owrite", grantKey: "owrite-key" }] } }).verdict).toBe("ask");
    const owExact = check("owrite", args, {
      ...base,
      projectGrants: { sha256: sha, grants: [{ tool: "owrite", grantKey: "owrite-key", argHash: argHash("owrite", args) }] },
    });
    expect(owExact.verdict).toBe("allow");
    expect(owExact.policyGrant).toEqual({ sha256: sha, index: 0 });
    expect(check("coderun", args, { ...base, projectGrants: { sha256: sha, grants: [{ tool: "coderun", grantKey: "coderun-key", argHash: argHash("coderun", args) }] } }).verdict).toBe("ask");
    expect(
      check("coderun", args, {
        ...base,
        projectGrants: { sha256: sha, grants: [{ tool: "coderun", grantKey: "coderun-key", argHash: argHash("coderun", args), taint: true }] },
      }).verdict,
    ).toBe("allow");
  });

  test("plan mode still denies and the always-ask class still asks", () => {
    const { root, ext } = setup("gates");
    const args = { path: join(ext, "note.txt"), content: "hello" };
    const sha = "0".repeat(64);
    const grants = { sha256: sha, grants: [{ tool: "write_file", grantKey: "write_file" }] };
    expect(check("write_file", args, { registry: defaultRegistry(), mode: "plan" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, projectGrants: grants }).verdict).toBe("deny");
    const weird = stubDef({ name: "weird", tier: "write", effectClass: "persistent_effect", paths: ["path"], inputSchema: z.strictObject({ path: z.string() }) });
    const registry = createRegistry([weird]);
    const inArgs = { path: join(root, "in.txt") };
    const verdict = check("weird", inArgs, { mode: "build" as const, projectRoot: root, registry, projectGrants: { sha256: sha, grants: [{ tool: "weird", grantKey: "weird" }] } });
    expect(verdict.verdict).toBe("ask");
    expect(verdict.askScope).toBe("always_ask_class");
    expect(verdict.policyGrant).toBeUndefined();
  });

  test("a run grant wins over a project grant", () => {
    const { root, ext } = setup("event-wins");
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const args = { path: join(ext, "note.txt"), content: "hello" };
      const sha = "0".repeat(64);
      const ev = recordGrant(
        db,
        "r",
        { scope: "run", tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", args), taint: false, registryVersion: defaultRegistry().version },
        "user",
      );
      const verdict = check("write_file", args, {
        mode: "build" as const,
        projectRoot: root,
        outsideRootPolicy: { allowedRoots: [ext] },
        db,
        runId: "r",
        registry: defaultRegistry(),
        projectGrants: { sha256: sha, grants: [{ tool: "write_file", grantKey: "write_file" }] },
      });
      expect(verdict.verdict).toBe("allow");
      expect(verdict.grantEventId).toBe(ev.id);
      expect(verdict.policyGrant).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("a model write to .koichi/policy.json asks with the policy_file scope", () => {
    const { root } = setup("self-read");
    const verdict = check("write_file", { path: join(root, APP_DIR, "policy.json"), content: "{}" }, { registry: defaultRegistry(), mode: "build" as const, projectRoot: root });
    expect(verdict.verdict).toBe("ask");
    expect(verdict.askScope).toBe("policy_file");
  });
});
