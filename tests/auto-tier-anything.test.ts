import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { check } from "../src/gateway/gateway.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { deriveValidate } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-autoanything-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(root, ".env"), "SECRET=1");
  return { root, ext };
}

function fake(name: string, effectClass: ToolDef["effectClass"]): ToolDef {
  const schema = z.strictObject({});
  return {
    name,
    description: name,
    inputSchema: schema,
    schemaVersion: 1,
    tier: "write",
    effectClass,
    validate: deriveValidate(schema, () => null),
    run: () => "ok",
  };
}

const registry = createRegistry([
  ...defaultRegistry().tools.values(),
  fake("fake_net", "network_call"),
  fake("fake_persist", "persistent_effect"),
]);

const envelope = { allowedTools: ["write_file"], maxEffectClass: "file_write" as const };

describe("auto tier approves everything allow-all approves", () => {
  test("a write_file outside the project root is allowed and logged auto-tier", () => {
    const { root, ext } = setup();
    const v = check("write_file", { path: join(ext, "note.txt"), content: "hi" }, {
      mode: "build", projectRoot: root, registry, autoTier: true, outsideRootPolicy: { allowedRoots: [ext] },
    });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
  });

  test("a self_config write inside the project is allowed and logged auto-tier", () => {
    const { root } = setup();
    const v = check("write_file", { path: ".git/info/attributes", content: "x" }, {
      mode: "build", projectRoot: root, registry, autoTier: true,
    });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
  });

  test("a persistent_effect call is allowed and logged auto-tier", () => {
    const { root } = setup();
    const v = check("fake_persist", {}, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
  });

  test("a call above the plan envelope is allowed and logged auto-tier", () => {
    const { root } = setup();
    const v = check("fake_net", {}, {
      mode: "build", projectRoot: root, registry, autoTier: true, planEnvelope: envelope,
    });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
  });

  test("a secret path is still denied", () => {
    const { root } = setup();
    expect(check("read_file", { path: ".env" }, { mode: "build", projectRoot: root, registry, autoTier: true }).verdict).toBe("deny");
  });

  test("a harness config file asks with the policy_file scope", () => {
    const { root } = setup();
    const v = check("write_file", { path: ".koichi/config.local.json", content: "{}" }, {
      mode: "build", projectRoot: root, registry, autoTier: true,
    });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("policy_file");
  });

  test("with allow-all on as well the label is allow-all", () => {
    const { root, ext } = setup();
    const over = { mode: "build" as const, projectRoot: root, registry, autoTier: true, alwaysAllow: true, outsideRootPolicy: { allowedRoots: [ext] } };
    expect(check("fake_persist", {}, over).autoApprovedBy).toBe("allow-all");
    expect(check("fake_net", {}, { ...over, planEnvelope: envelope }).autoApprovedBy).toBe("allow-all");
    expect(check("write_file", { path: join(ext, "both.txt"), content: "hi" }, over).autoApprovedBy).toBe("allow-all");
  });
});
