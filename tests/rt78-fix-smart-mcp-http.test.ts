import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { reviewerMayAnswer } from "../src/gateway/review/scope.ts";
import { buildServerTool } from "../src/mcp/server-tool.ts";
import type { McpToolState } from "../src/mcp/types.ts";
import { defaultRegistry, type ToolRegistry } from "../src/tools/registry.ts";

function withTool(def: { name: string }): ToolRegistry {
  return Object.freeze({ ...defaultRegistry(), hidden: (name: string) => (name === def.name ? (def as never) : undefined) });
}

function httpRegistry(): { registry: ToolRegistry; name: string } {
  const state: McpToolState = {
    definition: { name: "ping", description: "Ping the server.", inputSchema: { type: "object", properties: { msg: { type: "string" } } } },
    defHash: "h-http-fix",
    status: "on",
    textChecked: true,
  };
  const built = buildServerTool({ server: "api", state, runCall: async () => ({ text: "pong", isError: false }), http: true });
  if (!built.ok) throw new Error(built.reason);
  return { registry: withTool(built.def), name: built.def.name };
}

describe("smart mode sends remote server publish calls to the reviewer", () => {
  test("built-in smart defaults give an HTTP server tool a reviewer verdict, not a plain allow", () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-smart-"));
    try {
      const { registry, name } = httpRegistry();
      const v = check(name, { msg: "hi" }, { mode: "build", smart: true, projectRoot: root, registry });
      expect(v.verdict).toBe("ask");
      expect(v.permission?.value).toBe("review");
      expect(v.permission?.category).toBe("publish");
      expect(reviewerMayAnswer(v)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an explicit user smart.publish ask still asks a person", () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-smart-ask-"));
    try {
      const { registry, name } = httpRegistry();
      const permissions = mergePermissions(DEFAULT_TABLE, { smart: { publish: "ask" } }, undefined);
      const v = check(name, { msg: "hi" }, { mode: "build", smart: true, projectRoot: root, registry, permissions });
      expect(v.verdict).toBe("ask");
      expect(reviewerMayAnswer(v)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an explicit user smart.publish deny still denies", () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-smart-deny-"));
    try {
      const { registry, name } = httpRegistry();
      const permissions = mergePermissions(DEFAULT_TABLE, { smart: { publish: "deny" } }, undefined);
      const v = check(name, { msg: "hi" }, { mode: "build", smart: true, projectRoot: root, registry, permissions });
      expect(v.verdict).toBe("deny");
      expect(v.permission?.source).toBe("global");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("build mode still asks a person for the HTTP server tool", () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-smart-build-"));
    try {
      const { registry, name } = httpRegistry();
      const v = check(name, { msg: "hi" }, { mode: "build", projectRoot: root, registry });
      expect(v.verdict).toBe("ask");
      expect(reviewerMayAnswer(v)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("auto mode still allows the HTTP server tool", () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-smart-auto-"));
    try {
      const { registry, name } = httpRegistry();
      const v = check(name, { msg: "hi" }, { mode: "build", autoTier: true, projectRoot: root, registry });
      expect(v.verdict).toBe("allow");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a git push in smart still asks a person, not the reviewer", () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-smart-push-"));
    try {
      const v = check("run_cmd", { command: "git push" }, { mode: "build", smart: true, projectRoot: root, registry: defaultRegistry() });
      expect(v.verdict).toBe("ask");
      expect(reviewerMayAnswer(v)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
