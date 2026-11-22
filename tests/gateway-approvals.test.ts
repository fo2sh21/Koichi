import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { check } from "../src/gateway/gateway.ts";
import { matchApprovalRule } from "../src/gateway/approvals.ts";
import { deriveValidate, type EffectClass, type ToolDef } from "../src/tools/contracts.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function tmpRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "lma-approvals-"));
  dirs.push(d);
  const root = join(d, "proj");
  mkdirSync(root, { recursive: true });
  return root;
}

function fakeTool(over: Partial<ToolDef> & Pick<ToolDef, "name">): ToolDef {
  const schema = "inputSchema" in over && over.inputSchema ? over.inputSchema : z.strictObject({});
  return {
    description: `fake ${over.name}`,
    inputSchema: schema,
    schemaVersion: 1,
    tier: "write",
    validate: deriveValidate(schema, () => null),
    run: () => ({}),
    ...over,
  };
}

function pathSchema(): z.ZodType {
  return z.strictObject({ path: z.string().min(1) });
}

const fakeNet = fakeTool({ name: "fake_net", tier: "network", effectClass: "network_call" });
const fakePersist = fakeTool({ name: "fake_persist", tier: "persistent", effectClass: "persistent_effect", paths: ["path"], inputSchema: pathSchema() });
const fakeIrrev = fakeTool({
  name: "fake_irrev",
  tier: "write",
  effectClass: "file_write",
  reversibility: "irreversible",
  paths: ["path"],
  inputSchema: pathSchema(),
});

const registry = createRegistry([readFileTool, writeFileTool, fakeNet, fakePersist, fakeIrrev]);

const envelope = { allowedTools: ["read_file"], maxEffectClass: "read" as const, allowOutsideRoot: false };

describe("approvals.allow with an empty or missing list", () => {
  test("an envelope ask is unchanged", () => {
    const root = tmpRoot();
    const base = { mode: "build" as const, projectRoot: root, registry, planEnvelope: envelope };
    const noList = check("write_file", { path: "note.txt", content: "hi" }, base);
    const empty = check("write_file", { path: "note.txt", content: "hi" }, { ...base, approvalsAllow: [] });
    expect(noList.verdict).toBe("ask");
    expect(noList.askScope).toBe("amendment");
    expect(empty).toEqual(noList);
  });

  test("an always-ask class ask is unchanged", () => {
    const root = tmpRoot();
    const base = { mode: "build" as const, projectRoot: root, registry };
    const noList = check("fake_net", {}, base);
    const empty = check("fake_net", {}, { ...base, approvalsAllow: [] });
    expect(noList.verdict).toBe("ask");
    expect(noList.askScope).toBe("always_ask_class");
    expect(empty).toEqual(noList);
  });
});

describe("approvals.allow skipping asks inside the project root", () => {
  test("a tool-name entry skips the amendment ask", () => {
    const root = tmpRoot();
    const v = check("write_file", { path: "note.txt", content: "hi" }, {
      mode: "build",
      projectRoot: root,
      registry,
      planEnvelope: envelope,
      approvalsAllow: ["write_file"],
    });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("write_file");
  });

  test("an effect-class entry skips the always-ask ask", () => {
    const root = tmpRoot();
    const v = check("fake_net", {}, { mode: "build", projectRoot: root, registry, approvalsAllow: ["network_call"] });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("network_call");
  });

  test("the tool name wins over the class when both are listed", () => {
    const root = tmpRoot();
    const v = check("fake_net", {}, { mode: "build", projectRoot: root, registry, approvalsAllow: ["network_call", "fake_net"] });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("fake_net");
  });

  test("a pathless network_call approved by class allows every pathless call of that class", () => {
    const root = tmpRoot();
    const v = check("fake_net", {}, { mode: "build", projectRoot: root, registry, approvalsAllow: ["network_call"] });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("network_call");
    expect(v.inProjectRoot).toBe(true);
  });

  test("an allowed call without a skipped ask carries no autoApprovedBy key", () => {
    const root = tmpRoot();
    writeFileSync(join(root, "package.json"), '{"name":"t"}\n', "utf8");
    const v = check("read_file", { path: "package.json" }, {
      mode: "build",
      projectRoot: root,
      registry,
      planEnvelope: envelope,
      approvalsAllow: ["read_file"],
    });
    expect(v.verdict).toBe("allow");
    expect("autoApprovedBy" in v).toBe(false);
  });
});

describe("approvals.allow never loosens deny or non-skippable asks", () => {
  test("a self-config write_file still asks with always_ask_class", () => {
    const root = tmpRoot();
    const v = check("write_file", { path: "note.txt", content: "hi" }, {
      mode: "build",
      projectRoot: root,
      registry,
      harnessRoot: root,
      approvalsAllow: ["write_file"],
    });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("always_ask_class");
    expect(v.effectiveEffectClass).toBe("self_config");
    expect("autoApprovedBy" in v).toBe(false);
  });

  test("a persistent_effect tool listed by name still asks", () => {
    const root = tmpRoot();
    const v = check("fake_persist", { path: "note.txt" }, {
      mode: "build",
      projectRoot: root,
      registry,
      approvalsAllow: ["fake_persist"],
    });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("always_ask_class");
    expect("autoApprovedBy" in v).toBe(false);
  });

  test("an irreversible tool listed still asks with irreversible", () => {
    const root = tmpRoot();
    const v = check("fake_irrev", { path: "note.txt" }, {
      mode: "build",
      projectRoot: root,
      registry,
      approvalsAllow: ["fake_irrev"],
    });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("irreversible");
    expect("autoApprovedBy" in v).toBe(false);
  });

  test("a target in allowedRoots still asks with the tool listed", () => {
    const root = tmpRoot();
    const outside = mkdtempSync(join(tmpdir(), "lma-approvals-out-"));
    dirs.push(outside);
    const v = check("write_file", { path: join(outside, "f.txt"), content: "hi" }, {
      mode: "build",
      projectRoot: root,
      registry,
      outsideRootPolicy: { allowedRoots: [outside] },
      approvalsAllow: ["write_file"],
    });
    expect(v.verdict).toBe("ask");
    expect(v.inProjectRoot).toBe(false);
    expect("autoApprovedBy" in v).toBe(false);
  });

  test("a secret path still denies with the tool listed", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-approvals-sec-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });
    const v = check("write_file", { path: "state/x.txt", content: "hi" }, {
      mode: "build",
      projectRoot: root,
      registry,
      stateDir,
      approvalsAllow: ["write_file"],
    });
    expect(v.verdict).toBe("deny");
    expect("autoApprovedBy" in v).toBe(false);
  });

  test("a critical path still denies with the tool listed", () => {
    const root = tmpRoot();
    const v = check("write_file", { path: ".bashrc", content: "hi" }, {
      mode: "build",
      projectRoot: root,
      registry,
      approvalsAllow: ["write_file", "file_write"],
    });
    expect(v.verdict).toBe("deny");
    expect("autoApprovedBy" in v).toBe(false);
  });
});

describe("matchApprovalRule", () => {
  const cases: Array<{ allow: readonly string[] | undefined; tool: string; effectClass: EffectClass; inRoot: boolean; want: string | null }> = [
    { allow: undefined, tool: "write_file", effectClass: "file_write", inRoot: true, want: null },
    { allow: [], tool: "write_file", effectClass: "file_write", inRoot: true, want: null },
    { allow: ["write_file"], tool: "write_file", effectClass: "file_write", inRoot: false, want: null },
    { allow: ["write_file"], tool: "write_file", effectClass: "self_config", inRoot: true, want: null },
    { allow: ["fake_persist"], tool: "fake_persist", effectClass: "persistent_effect", inRoot: true, want: null },
    { allow: ["self_config"], tool: "write_file", effectClass: "self_config", inRoot: true, want: "self_config" },
    { allow: ["persistent_effect"], tool: "fake_persist", effectClass: "persistent_effect", inRoot: true, want: "persistent_effect" },
    { allow: ["write_file"], tool: "write_file", effectClass: "file_write", inRoot: true, want: "write_file" },
    { allow: ["file_write"], tool: "write_file", effectClass: "file_write", inRoot: true, want: "file_write" },
    { allow: ["file_write", "write_file"], tool: "write_file", effectClass: "file_write", inRoot: true, want: "write_file" },
    { allow: ["read_file"], tool: "write_file", effectClass: "file_write", inRoot: true, want: null },
    { allow: ["read"], tool: "write_file", effectClass: "file_write", inRoot: true, want: null },
  ];
  for (const c of cases) {
    test(`${JSON.stringify(c.allow)} tool=${c.tool} class=${c.effectClass} inRoot=${c.inRoot} -> ${c.want}`, () => {
      expect(matchApprovalRule(c.allow, c.tool, c.effectClass, c.inRoot)).toBe(c.want);
    });
  }
});
