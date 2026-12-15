import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { projectEvent } from "../src/daemon/project.ts";
import { buildSessionExport } from "../src/daemon/sessions/export.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { check } from "../src/gateway/chain.ts";
import { argHash, recordGrant } from "../src/gateway/grants.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { resumeCodeGraphOpts } from "../src/runtime/resume-code-graph.ts";
import { createToolCatalog } from "../src/tools/catalog.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { attach, createSession, dial, initialize, type RpcClient } from "./daemon-rpc.ts";
import { cleanupScratch, collectTurnUntilEnd, makeCustomTool, makeScratch } from "./e1-catalog-helpers.ts";
import { scripted } from "./scripted-provider.ts";

afterAll(cleanupScratch);

describe("E1 tool catalog and registry proofs", () => {
  test("runGraph, resumeGraph, check, and resumeCodeGraphOpts enforce and preserve the entry registry", async () => {
    const { root, stateDir } = makeScratch("lma-e1-entry-");
    const db = openLog(":memory:");
    try {
      const customWrite = makeCustomTool({
        name: "custom_note",
        tier: "write",
        effectClass: "file_write",
        onRun: (args, abs) => {
          writeFileSync(abs, args.content ?? "written", "utf8");
          return { ok: true, abs, postSha256: sha256Hex(readFileSync(abs)) };
        },
      });
      const customNet = makeCustomTool({
        name: "custom_net_probe",
        tier: "network",
        effectClass: "network_call",
      });
      const customReg = createRegistry([...defaultRegistry().tools.values(), customWrite, customNet]);
      const baseReg = defaultRegistry();

      expect(check("custom_note", { path: "note.txt", content: "hi" }, { mode: "build", projectRoot: root, stateDir, registry: customReg }).verdict).toBe("allow");
      expect(check("custom_note", { path: "note.txt", content: "hi" }, { mode: "build", projectRoot: root, stateDir, registry: baseReg })).toEqual({
        verdict: "deny",
        reason: "unknown tool: custom_note",
      });

      expect(check("custom_net_probe", { path: "https://example.test" }, { mode: "build", projectRoot: root, stateDir, registry: customReg }).verdict).toBe("ask");
      expect(check("custom_net_probe", { path: "https://example.test" }, { mode: "build", projectRoot: root, stateDir, registry: baseReg })).toEqual({
        verdict: "deny",
        reason: "unknown tool: custom_net_probe",
      });

      const planManifest: GraphManifestSpec = {
        id: "e1-plan-custom",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "r-1",
        planEnvelope: {
          allowedTools: ["custom_note"],
          maxEffectClass: "network_call",
          allowOutsideRoot: false,
        },
        nodes: [
          { id: "r-1", kind: "reason", declaredEffectClass: "network_call" },
          { id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: "out.txt" } },
          { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "r-1", to: "v-1" },
          { from: "v-1", to: "s-1", when: "pass" },
        ],
      };

      const paused = await runGraph(db, "r-entry-1", planManifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry: customReg,
        provider: scripted([
          { proposals: [{ tool: "custom_note", args: { path: "out.txt", content: "from-custom" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
          { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        ]),
      });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-plan-approval");

      const mismatch = await resumeGraph(db, "r-entry-1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry: baseReg,
        approvePlan: true,
      });
      expect(mismatch.status).toBe("failed");
      expect(mismatch.reason).toBe("registry_invalidated");

      const provider2 = scripted([
        { proposals: [{ tool: "custom_note", args: { path: "out.txt", content: "from-custom" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ]);
      const paused2 = await runGraph(db, "r-entry-2", planManifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry: customReg,
        provider: provider2,
      });
      expect(paused2.status).toBe("paused");
      const resumed = await resumeGraph(db, "r-entry-2", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry: customReg,
        provider: provider2,
        approvePlan: true,
      });
      expect(resumed.status).toBe("succeeded");
      expect(readFileSync(join(root, "out.txt"), "utf8")).toBe("from-custom");

      const catalog = createToolCatalog(baseReg);
      const basePaused = await runGraph(
        db,
        "r-base-pin",
        {
          id: "e1-plan-base",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "r-1",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "network_call", allowOutsideRoot: false },
          nodes: [
            { id: "r-1", kind: "reason", declaredEffectClass: "network_call" },
            { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [{ from: "r-1", to: "s-1" }],
        },
        {
          mode: "build",
          projectRoot: root,
          stateDir,
          registry: catalog.base,
          provider: scripted([{ finalAnswer: "ok", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]),
        },
      );
      expect(basePaused.status).toBe("paused");
      const cgEnabled = effectiveCodeGraph({ enabled: true }, undefined);
      expect(resumeCodeGraphOpts(catalog, db, stateDir, "r-base-pin", cgEnabled)).toEqual({ registry: catalog.base });
    } finally {
      db.close();
    }
  });

  test("grants recorded under registry A are not honoured under registry B with a different version", () => {
    const { root, ext, stateDir } = makeScratch("lma-e1-grant-ver-");
    const db = openLog(":memory:");
    try {
      const outsideProbePath = join(ext, "probe.txt");
      writeFileSync(outsideProbePath, "probe", "utf8");
      const probeTool = makeCustomTool({
        name: "custom_probe_ext",
        tier: "read",
        effectClass: "read",
        resolveTarget: () => outsideProbePath,
      });
      const harmlessExtra = makeCustomTool({
        name: "harmless_extra_tool",
        tier: "read",
        effectClass: "read",
      });
      const regA = createRegistry([...defaultRegistry().tools.values(), probeTool]);
      const regB = createRegistry([...defaultRegistry().tools.values(), probeTool, harmlessExtra]);
      expect(regB.version).not.toBe(regA.version);

      const runId = "r-grant-ver";
      const args = { path: outsideProbePath };
      startRun(db, runId);

      expect(check("custom_probe_ext", args, { mode: "build", projectRoot: root, stateDir, db, runId, registry: regA }).verdict).toBe("ask");
      expect(check("custom_probe_ext", args, { mode: "build", projectRoot: root, stateDir, db, runId, registry: regB }).verdict).toBe("ask");

      recordGrant(
        db,
        runId,
        {
          scope: "run",
          tool: "custom_probe_ext",
          grantKey: "custom_probe_ext",
          argHash: argHash("custom_probe_ext", args),
          taint: false,
          registryVersion: regA.version,
        },
        "user",
      );

      expect(check("custom_probe_ext", args, { mode: "build", projectRoot: root, stateDir, db, runId, registry: regA }).verdict).toBe("allow");
      expect(check("custom_probe_ext", args, { mode: "build", projectRoot: root, stateDir, db, runId, registry: regB }).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("daemon pins its catalog registry per session for tool execution, fanout ask cards, session-allow, export, and models.list", async () => {
    const saved = process.env[USER_CONFIG_ENV];
    const { base, root, ext, stateDir } = makeScratch("lma-e1-daemon-");
    const extTarget = join(ext, "outside.txt");
    writeFileSync(extTarget, "initial", "utf8");

    writeFileSync(
      join(base, "config.json"),
      JSON.stringify({ approvals: { allow: ["repo_map", "custom_ext_write"] } }),
      "utf8",
    );

    const customExtWrite = makeCustomTool({
      name: "custom_ext_write",
      tier: "write",
      effectClass: "file_write",
      outsideWrite: true,
      resolveTarget: () => extTarget,
      onRun: (args, abs) => {
        writeFileSync(abs, args.content ?? "updated", "utf8");
        return { ok: true, abs, postSha256: sha256Hex(readFileSync(abs)) };
      },
    });
    const customNetAsk = makeCustomTool({
      name: "custom_net_call",
      tier: "network",
      effectClass: "network_call",
      onRun: () => ({ ok: true, fetched: true }),
    });

    const catalog = createToolCatalog(
      createRegistry([...defaultRegistry().tools.values(), customExtWrite, customNetAsk]),
    );

    let turnIndex = 0;
    const db = openLog(":memory:");
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let client: RpcClient | undefined;
    try {
      delete process.env[USER_CONFIG_ENV];
      const prop = (tool: string, args: Record<string, unknown>) => ({
        proposals: [{ tool, args }],
        stopReason: "continue" as const,
        tokensIn: 1,
        tokensOut: 1,
      });
      const done = (finalAnswer: string) => ({ finalAnswer, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });
      daemon = await startDaemon({
        stateDir,
        db,
        catalog,
        pollMs: 20,
        providerFactory: () =>
          scripted((step) => {
            if (turnIndex < 2) {
              return step === 0
                ? prop("custom_ext_write", { path: extTarget, content: "turn1" })
                : done(turnIndex === 0 ? "wrote outside once" : "auto allowed from session");
            }
            return step === 0 ? prop("custom_net_call", { path: "https://example.test" }) : done("net done");
          }),
      });

      const rpc = attach(await dial(daemon.endpoint));
      client = rpc;
      await initialize(rpc);

      rpc.call("models.list", { projectRoot: root }, 2);
      const modelsRes = await rpc.reply();
      expect(modelsRes["error"]).toBeUndefined();

      const sessionId = await createSession(rpc, 3, root, "build");
      rpc.call("sessions.subscribe", { sessionId }, 4);
      await rpc.reply();

      rpc.call("prompt", { sessionId, text: "first outside write" }, 5);
      const turn1Id = ((await rpc.reply())["result"] as { turnId: string }).turnId;
      const turn1Items = await collectTurnUntilEnd(rpc, turn1Id, async (ask) => {
        expect(ask.item["tool"]).toBe("custom_ext_write");
        expect(ask.item["kind"]).toBe("amendment");
        expect(ask.item["grantable"]).toBe(false);
        expect(ask.item["sessionAllowable"]).not.toBe(false);
        rpc.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "session" }, 6);
        expect(await rpc.reply()).toMatchObject({ result: { accepted: true } });
      });
      expect(turn1Items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(readFileSync(extTarget, "utf8")).toBe("turn1");

      turnIndex = 1;
      rpc.call("prompt", { sessionId, text: "repeat outside write" }, 7);
      const turn2Id = ((await rpc.reply())["result"] as { turnId: string }).turnId;
      const turn2Items = await collectTurnUntilEnd(rpc, turn2Id);
      expect(turn2Items.filter((i) => i["type"] === "ask.resolved")).toHaveLength(1);
      expect(turn2Items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });

      turnIndex = 2;
      rpc.call("prompt", { sessionId, text: "call network tool" }, 8);
      const turn3Id = ((await rpc.reply())["result"] as { turnId: string }).turnId;
      const turn3Items = await collectTurnUntilEnd(rpc, turn3Id, async (ask) => {
        expect(ask.item["tool"]).toBe("custom_net_call");
        expect(ask.item["grantable"]).toBe(false);
        expect(ask.item["sessionAllowable"]).toBe(false);

        rpc.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "session" }, 9);
        const refused = await rpc.reply();
        expect(refused["error"]).toBeDefined();

        rpc.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 10);
        expect(await rpc.reply()).toMatchObject({ result: { accepted: true } });
      });
      expect(turn3Items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });

      const jsonlWithReg = buildSessionExport(db, sessionId, "jsonl", catalog.base)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const asksWithReg = jsonlWithReg.filter((it) => it["type"] === "ask.opened");
      expect(asksWithReg).toHaveLength(3);
      expect(asksWithReg[0]).toMatchObject({ tool: "custom_ext_write", kind: "amendment", grantable: false });
      expect(asksWithReg[0]!["sessionAllowable"]).not.toBe(false);
      expect(asksWithReg[1]).toMatchObject({ tool: "custom_ext_write", kind: "amendment", grantable: false });
      expect(asksWithReg[1]!["sessionAllowable"]).not.toBe(false);
      expect(asksWithReg[2]).toMatchObject({ tool: "custom_net_call", grantable: false, sessionAllowable: false });

      const jsonlNoReg = buildSessionExport(db, sessionId, "jsonl")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const asksNoReg = jsonlNoReg.filter((it) => it["type"] === "ask.opened");
      expect(asksNoReg[0]).toMatchObject({ tool: "custom_ext_write", grantable: false, sessionAllowable: false });

      const fakeRow = {
        id: 2,
        run_id: "t1",
        seq: 2,
        ts: "2026-12-15T00:00:00.000Z",
        actor: "kernel",
        kind: "run.paused",
        payload: JSON.stringify({ tool: "custom_ext_write", askScope: "outside_root", reason: "awaiting-ask" }),
        parent_id: 1,
      } as never;
      const withRegCard = projectEvent(fakeRow, {
        proposalArgs: () => ({ tool: "custom_ext_write", args: { path: extTarget, content: "x" } }),
        registry: catalog.base,
      }) as Record<string, unknown>;
      const withoutRegCard = projectEvent(fakeRow, {
        proposalArgs: () => ({ tool: "custom_ext_write", args: { path: extTarget, content: "x" } }),
      }) as Record<string, unknown>;
      expect(withRegCard["grantable"]).toBeUndefined();
      expect(withRegCard["sessionAllowable"]).toBeUndefined();
      expect(withoutRegCard).toMatchObject({ grantable: false, sessionAllowable: false });
    } finally {
      if (saved === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = saved;
      client?.close();
      await daemon?.close();
      db.close();
    }
  });
});
