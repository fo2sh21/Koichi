import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { check } from "../src/gateway/gateway.ts";
import { auditToolsTierMatrix } from "../src/runtime/cli.ts";
import { askUserTool } from "../src/tools/ask_user.ts";
import { concurrencyOf, type Classification, type EffectClass, type ToolDef } from "../src/tools/contracts.ts";
import { currentTimeTool } from "../src/tools/current_time.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { DEFAULT_REGISTRY_VERSION } from "./golden/registry-golden.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-toolcontract-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  return { root, stateDir };
}

let stubSeq = 0;
function stubDef(partial: Partial<ToolDef> & { name: string }): ToolDef {
  stubSeq += 1;
  return {
    description: `stub tool ${stubSeq}`,
    inputSchema: z.strictObject({}),
    schemaVersion: 1,
    tier: "read",
    validate: () => null,
    run: () => "stub-output",
    ...partial,
  };
}

const grantBase: Classification = {
  effectClass: "read",
  readOnly: true,
  grantKey: "custom-grant",
  outsideWrite: false,
  runsProjectCode: true,
};

function classifyReadTool(): ToolDef {
  return stubDef({
    name: "classify_stub",
    classify: () => ({ ...grantBase }),
    classifyRange: ["read", "file_write"],
  });
}

describe("concurrencyOf", () => {
  test("read tools default to parallel, write tools to serial", () => {
    expect(concurrencyOf(currentTimeTool)).toBe("parallel");
    expect(concurrencyOf(writeFileTool)).toBe("serial");
  });
  test("explicit override wins and ask_user is serial", () => {
    const serialRead = stubDef({ name: "serial_read", concurrency: "serial" });
    expect(concurrencyOf(serialRead)).toBe("serial");
    const parallelWrite = stubDef({ name: "parallel_write", tier: "write", concurrency: "parallel" });
    expect(concurrencyOf(parallelWrite)).toBe("parallel");
    expect(concurrencyOf(askUserTool)).toBe("serial");
  });
});

describe("createRegistry classify validation", () => {
  test("rejects classify without classifyRange and the reverse", () => {
    expect(() => createRegistry([stubDef({ name: "no_range", classify: () => ({ ...grantBase }) })])).toThrow(
      "classify requires a non-empty classifyRange",
    );
    const range: readonly EffectClass[] = ["read"];
    expect(() => createRegistry([stubDef({ name: "no_classify", classifyRange: range })])).toThrow(
      "classifyRange requires classify",
    );
  });
  test("default registry version is unchanged", () => {
    expect(defaultRegistry().version).toBe(DEFAULT_REGISTRY_VERSION);
  });
});

describe("gateway classification", () => {
  test("classify result reaches an allow verdict", () => {
    const { root } = setup("classify-allow");
    const verdict = check("classify_stub", {}, { mode: "build", projectRoot: root, registry: createRegistry([classifyReadTool()]) });
    expect(verdict.verdict).toBe("allow");
    expect(verdict.classification).toEqual(grantBase);
  });
  test("classify sees the allowed roots from the outside-root policy", () => {
    const { root } = setup("classify-roots");
    const other = join(root, "..", "other-root");
    let seen: readonly string[] | undefined;
    const def = stubDef({
      name: "classify_roots",
      classify: (_a, ctx) => {
        seen = ctx.allowedRoots;
        return { ...grantBase };
      },
      classifyRange: ["read"],
    });
    check("classify_roots", {}, { mode: "build", projectRoot: root, outsideRootPolicy: { allowedRoots: [other] }, registry: createRegistry([def]) });
    expect(seen).toEqual([other]);
  });

  test("classify returning a write class forces readOnly false", () => {
    const { root } = setup("classify-write");
    const def = stubDef({
      name: "promote_stub",
      classify: () => ({ ...grantBase, effectClass: "file_write" as EffectClass }),
      classifyRange: ["read", "file_write"],
    });
    const verdict = check("promote_stub", {}, { mode: "build", projectRoot: root, registry: createRegistry([def]) });
    expect(verdict.verdict).toBe("allow");
    expect(verdict.effectiveEffectClass).toBe("file_write");
    expect(verdict.classification).toEqual({ ...grantBase, effectClass: "file_write", readOnly: false });
  });
  test("throwing classify denies and undeclared class denies", () => {
    const { root } = setup("classify-deny");
    const throwing = stubDef({
      name: "throw_stub",
      classify: () => {
        throw new Error("boom");
      },
      classifyRange: ["read"],
    });
    const threw = check("throw_stub", {}, { mode: "build", projectRoot: root, registry: createRegistry([throwing]) });
    expect(threw.verdict).toBe("deny");
    expect(threw.reason).toBe("classify failed: boom");
    const undeclared = stubDef({
      name: "undeclared_stub",
      classify: () => ({ ...grantBase, effectClass: "network_call" as EffectClass }),
      classifyRange: ["read"],
    });
    const bad = check("undeclared_stub", {}, { mode: "build", projectRoot: root, registry: createRegistry([undeclared]) });
    expect(bad.verdict).toBe("deny");
    expect(bad.reason).toBe("classify returned undeclared class network_call");
  });
  test("self-config path promotes over the classify result", () => {
    const { root } = setup("classify-selfcfg");
    const def = stubDef({
      name: "selfcfg_stub",
      tier: "write",
      inputSchema: z.strictObject({ path: z.string() }),
      paths: ["path"],
      classify: () => ({ ...grantBase, effectClass: "file_write" as EffectClass, readOnly: false }),
      classifyRange: ["file_write", "self_config"],
    });
    const verdict = check(
      "selfcfg_stub",
      { path: ".git/hooks/pre-commit" },
      { mode: "build", projectRoot: root, registry: createRegistry([def]) },
    );
    expect(verdict.verdict).toBe("ask");
    expect(verdict.effectiveEffectClass).toBe("self_config");
    expect(verdict.classification).toEqual({ ...grantBase, effectClass: "self_config", readOnly: false });
  });
  test("built-in tools get the default classification", () => {
    const { root } = setup("builtin-class");
    const now = check("current_time", {}, { mode: "build", projectRoot: root });
    expect(now.verdict).toBe("allow");
    expect(now.classification).toEqual({
      effectClass: "read",
      readOnly: true,
      grantKey: "current_time",
      outsideWrite: false,
      runsProjectCode: false,
    });
    const read = check("read_file", { path: "a.txt" }, { mode: "build", projectRoot: root });
    expect(read.verdict).toBe("allow");
    expect(read.classification).toEqual({
      effectClass: "read",
      readOnly: true,
      grantKey: "read_file",
      outsideWrite: false,
      runsProjectCode: false,
    });
  });
});

describe("tier matrix audit", () => {
  test("reports a classifyRange class the tier does not allow", () => {
    const range: readonly EffectClass[] = ["file_write"];
    const def = stubDef({
      name: "bad_stub",
      classify: () => ({ ...grantBase, effectClass: "file_write" as EffectClass, readOnly: false }),
      classifyRange: range,
    });
    const result = auditToolsTierMatrix(createRegistry([def]));
    expect(result.ok).toBe(false);
    expect(result.findings).toContain(
      "registered tool 'bad_stub' classify may return file_write, not allowed for tier=read",
    );
  });
});
