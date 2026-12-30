import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import type { AskScope, Verdict } from "../src/gateway/chain-types.ts";
import type { PermCategory } from "../src/gateway/permissions/categories.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { autoApproveMayAnswer, type AutoApproveCheckInput } from "../src/graph/engine/hook-answer.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import type { EffectClass, Reversibility } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { makeHookHarness, type HookHarness } from "./hooks-engine-helpers.ts";
import { scripted } from "./scripted-provider.ts";

const harnesses: HookHarness[] = [];
const dbs: Array<ReturnType<typeof openLog>> = [];

function createHarness() {
  const h = makeHookHarness("lma-hook-answer-");
  harnesses.push(h);
  const db = openLog(":memory:");
  dbs.push(db);
  return { h, db, registry: defaultRegistry() };
}

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const PROJECT = "/tmp/proj";
function baseInput(overrides: Partial<AutoApproveCheckInput> = {}): AutoApproveCheckInput {
  const verdict: Verdict = {
    verdict: "ask",
    reason: "needs approval",
    abs: `${PROJECT}/src/index.ts`,
    inProjectRoot: true,
    effectiveEffectClass: "file_write",
    reversibility: "reversible",
    permission: { mode: "build", category: "writeProject", value: "ask", source: "global" },
  };
  return {
    verdict,
    toolName: "write_file",
    args: { path: "src/index.ts", content: "hi" },
    mode: "build",
    attended: true,
    isMcp: false,
    projectRoot: PROJECT,
    tainted: false,
    ...overrides,
  };
}

describe("autoApproveMayAnswer allow-list", () => {
  test("allows ordinary file write inside project and ordinary command", () => {
    expect(autoApproveMayAnswer(baseInput())).toBe(true);
    expect(
      autoApproveMayAnswer(
        baseInput({
          toolName: "run_cmd",
          args: { command: "bun test ./tests/a.test.ts" },
          verdict: {
            verdict: "ask",
            reason: "needs approval",
            abs: undefined,
            inProjectRoot: true,
            effectiveEffectClass: "process_spawn",
            reversibility: "reversible",
            askScope: "always_ask_class",
            permission: { mode: "build", category: "cmd", value: "ask", source: "global" },
          },
        }),
      ),
    ).toBe(true);
  });

  const askScopes: Array<[string, AskScope | undefined, boolean]> = [
    ["undefined", undefined, true],
    ["always_ask_class with allowed perm", "always_ask_class", true],
    ["outside_root", "outside_root", false],
    ["irreversible", "irreversible", false],
    ["amendment", "amendment", false],
    ["policy_file", "policy_file", false],
    ["unknown scope", "something_new" as AskScope, false],
  ];
  for (const [label, scope, expected] of askScopes) {
    test(`askScope=${label} -> ${expected}`, () => {
      const inp = baseInput();
      expect(autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, askScope: scope } })).toBe(expected);
    });
  }

  test("always_ask_class without allowed permission category is denied", () => {
    const inp = baseInput();
    expect(
      autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, askScope: "always_ask_class", permission: undefined } }),
    ).toBe(false);
  });

  const effectClasses: Array<[EffectClass | "unknown_class", boolean]> = [
    ["read", false],
    ["file_write", true],
    ["git_commit", false],
    ["process_spawn", false],
    ["gui_action", false],
    ["network_call", false],
    ["external_service", false],
    ["spawn", false],
    ["opaque", false],
    ["self_config", false],
    ["persistent_effect", false],
    ["unknown_class", false],
  ];
  for (const [eff, expected] of effectClasses) {
    test(`effectClass=${eff} on write_file -> ${expected}`, () => {
      const inp = baseInput();
      expect(
        autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, effectiveEffectClass: eff as EffectClass } }),
      ).toBe(expected);
    });
  }

  const permCategories: Array<[PermCategory | "unknown_cat", boolean]> = [
    ["readProject", false],
    ["writeProject", true],
    ["irreversible", false],
    ["readOutside", false],
    ["writeOutside", false],
    ["cmdReadOnly", true],
    ["cmd", true],
    ["cmdRisky", false],
    ["network", false],
    ["publish", false],
    ["system", false],
    ["harnessConfig", false],
    ["unknown_cat", false],
  ];
  for (const [cat, expected] of permCategories) {
    test(`permCategory=${cat} -> ${expected}`, () => {
      const inp = baseInput();
      expect(
        autoApproveMayAnswer({
          ...inp,
          verdict: {
            ...inp.verdict,
            permission: { mode: "build", category: cat as PermCategory, value: "ask", source: "global" },
          },
        }),
      ).toBe(expected);
    });
  }

  const reversibilities: Array<[Reversibility | undefined, boolean]> = [
    ["reversible", true],
    ["compensable", false],
    ["irreversible", false],
    [undefined, false],
  ];
  for (const [rev, expected] of reversibilities) {
    test(`reversibility=${String(rev)} -> ${expected}`, () => {
      const inp = baseInput();
      expect(autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, reversibility: rev } })).toBe(expected);
    });
  }

  test("rejects mode=plan, unattended, MCP, outside, amendment, verification, tainted, git push, policy/skill/package paths", () => {
    const inp = baseInput();
    expect(autoApproveMayAnswer({ ...inp, mode: "plan" })).toBe(false);
    expect(autoApproveMayAnswer({ ...inp, attended: false })).toBe(false);
    expect(autoApproveMayAnswer({ ...inp, autoTier: true })).toBe(false);
    expect(autoApproveMayAnswer({ ...inp, isMcp: true })).toBe(false);
    expect(autoApproveMayAnswer({ ...inp, isVerification: true })).toBe(false);
    expect(autoApproveMayAnswer({ ...inp, tainted: true })).toBe(false);
    expect(autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, inProjectRoot: false } })).toBe(false);
    expect(autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, amendmentRequired: true } })).toBe(false);
    expect(
      autoApproveMayAnswer({
        ...inp,
        verdict: { ...inp.verdict, outsideItem: { kind: "hook", name: "h", hash: "a".repeat(64) } },
      }),
    ).toBe(false);
    expect(
      autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, abs: `${PROJECT}/.koichi/config.json` } }),
    ).toBe(false);
    expect(
      autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, abs: `${PROJECT}/.agents/skills/s/SKILL.md` } }),
    ).toBe(false);
    expect(
      autoApproveMayAnswer({ ...inp, verdict: { ...inp.verdict, abs: `${PROJECT}/package.json` } }),
    ).toBe(false);

    const cmdBase = baseInput({
      toolName: "run_cmd",
      args: { command: "echo hi" },
      verdict: {
        verdict: "ask",
        reason: "needs approval",
        inProjectRoot: true,
        effectiveEffectClass: "process_spawn",
        reversibility: "reversible",
        permission: { mode: "build", category: "cmd", value: "ask", source: "global" },
      },
    });
    expect(autoApproveMayAnswer({ ...cmdBase, args: { command: "git push origin main" } })).toBe(false);
    expect(autoApproveMayAnswer({ ...cmdBase, args: { command: "echo x > package.json" } })).toBe(false);
    expect(autoApproveMayAnswer({ ...cmdBase, args: { command: "echo x > .agents/skills/a/SKILL.md" } })).toBe(false);
    expect(autoApproveMayAnswer({ ...cmdBase, args: { command: "echo x > .koichi/config.json" } })).toBe(false);
  });
});

describe("engine auto-approve hook", () => {
  test("auto-approve logs hook.answered without human approval, and bodyguard still runs afterwards", async () => {
    const { h, db, registry } = createHarness();
    const approveScript = h.writeScript("aa.js", `function decide(event) { return event.tool === "write_file"; }`);
    const guardScript = h.writeScript("g.js", `console.log(JSON.stringify({ decision: "refuse", reason: "guard wins" }));`);
    h.writeConfig({
      aa: { job: "auto-approve", script: approveScript },
      g: { job: "bodyguard", command: process.execPath, args: [guardScript], tools: ["write_file"] },
    });
    h.approveAll();
    const hooks = h.openHooks();
    const perms = effectivePermissions({ permissions: { build: { writeProject: "ask" } } }, undefined);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "hello.txt", content: "world" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      permissions: perms,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });

    expect(out.status).toBe("succeeded");
    expect(existsSync(join(h.projectRoot, "hello.txt"))).toBe(false);
    const answered = out.events.filter((e) => e.kind === "hook.answered");
    expect(answered).toHaveLength(1);
    expect(JSON.parse(answered[0]!.payload).hook).toBe("aa");
    expect(out.events.filter((e) => e.kind === "grant.recorded")).toHaveLength(0);
    const denied = out.events.filter((e) => e.kind === "tool.denied" && JSON.parse(e.payload).refusedBy === "hook");
    expect(denied).toHaveLength(1);
  });

  test("auto-approve allows ordinary write with null humanApprovalId and autoApprovedBy hook:name:hash", async () => {
    const { h, db, registry } = createHarness();
    const approveScript = h.writeScript("aa.js", `function decide(event) { return event.tool === "write_file"; }`);
    h.writeConfig({ aa: { job: "auto-approve", script: approveScript } });
    h.approveAll();
    const hooks = h.openHooks();
    const perms = effectivePermissions({ permissions: { build: { writeProject: "ask" } } }, undefined);

    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "ok.txt", content: "yes" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      attended: true,
      permissions: perms,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });

    expect(out.status).toBe("succeeded");
    expect(readFileSync(join(h.projectRoot, "ok.txt"), "utf8")).toBe("yes");
    const approved = out.events.filter((e) => e.kind === "tool.approved");
    expect(approved).toHaveLength(1);
    const ap = JSON.parse(approved[0]!.payload);
    expect(ap.humanApprovalId).toBeNull();
    expect(String(ap.autoApprovedBy)).toMatch(/^hook:aa:[0-9a-f]{64}$/);
  });

  test("move_path checks both sides and rejects directories end to end through runGraph", async () => {
    const { h, registry } = createHarness();
    const approveScript = h.writeScript("aa.js", `function decide(event) { return event.tool === "move_path"; }`);
    h.writeConfig({ aa: { job: "auto-approve", script: approveScript } });
    h.approveAll();
    const hooks = h.openHooks();
    const perms = effectivePermissions({ permissions: { build: { writeProject: "ask" } } }, undefined);

    mkdirSync(join(h.projectRoot, "skills", "demo"), { recursive: true });
    mkdirSync(join(h.projectRoot, "adir"), { recursive: true });
    writeFileSync(join(h.projectRoot, "a.txt"), "alpha");
    writeFileSync(join(h.projectRoot, "package.json"), "{}");
    writeFileSync(join(h.projectRoot, "Makefile"), "all:\n");
    writeFileSync(join(h.projectRoot, "GNUmakefile"), "all:\n");
    writeFileSync(join(h.projectRoot, "AGENTS.md"), "# agents\n");
    writeFileSync(join(h.projectRoot, "CLAUDE.md"), "# claude\n");
    writeFileSync(join(h.projectRoot, "skills", "demo", "SKILL.md"), "# skill\n");
    writeFileSync(join(h.projectRoot, "adir", "child.txt"), "child");

    const runMove = async (runId: string, from: string, to: string, overwrite?: boolean) => {
      const db = openLog(":memory:");
      dbs.push(db);
      const args: Record<string, unknown> = { from, to };
      if (overwrite !== undefined) args.overwrite = overwrite;
      const provider = scripted([
        { proposals: [{ tool: "move_path", args }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      return await runGraph(db, runId, buildReActGraph({ id: runId, tier: "direct", prompt: "move", verify: { verifierKind: "effects_hash" } }), {
        mode: "build",
        attended: true,
        permissions: perms,
        projectRoot: h.projectRoot,
        stateDir: h.stateDir,
        registry,
        provider,
        model: "stub",
        hooks,
      });
    };

    const blockedMoves: Array<[string, string, boolean?]> = [
      ["package.json", "notes2.txt"],
      ["a.txt", "package.json", true],
      ["Makefile", "m2.txt"],
      ["GNUmakefile", "gm2.txt"],
      ["AGENTS.md", "agents2.md"],
      ["CLAUDE.md", "claude2.md"],
      ["skills/demo/SKILL.md", "notes3.txt"],
      ["adir", "bdir"],
    ];
    for (let i = 0; i < blockedMoves.length; i++) {
      const [from, to, overwrite] = blockedMoves[i]!;
      const out = await runMove(`r-blocked-${i}`, from, to, overwrite);
      expect(out.events.filter((e) => e.kind === "hook.answered"), `${from} -> ${to}`).toHaveLength(0);
      expect(existsSync(join(h.projectRoot, from)), `${from} stays`).toBe(true);
    }
    expect(existsSync(join(h.projectRoot, "notes2.txt"))).toBe(false);
    expect(existsSync(join(h.projectRoot, "bdir"))).toBe(false);
    expect(readFileSync(join(h.projectRoot, "package.json"), "utf8")).toBe("{}");

    const okOut = await runMove("r-allowed", "a.txt", "moved.txt");
    expect(okOut.status).toBe("succeeded");
    expect(okOut.events.filter((e) => e.kind === "hook.answered")).toHaveLength(1);
    expect(existsSync(join(h.projectRoot, "a.txt"))).toBe(false);
    expect(readFileSync(join(h.projectRoot, "moved.txt"), "utf8")).toBe("alpha");
  });
});
