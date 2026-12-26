import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { extractPendingAsk } from "../src/daemon/sessions/turns.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { OutsideItemRef } from "../src/graph/engine/outside-open-ask.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { GuideSet } from "../src/guides/service.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const humanAdmin = { clientId: "h1", name: "owner", kind: "human" as const, scopes: ["admin"], projects: [] as string[] };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupGuide() {
  const base = mkdtempSync(join(tmpdir(), "lma-guide-open-ask-"));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const script = join(base, "guide.js");
  const marker = join(base, "ran.txt");
  writeFileSync(
    script,
    `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n"); console.log("GUIDE_OUTPUT");\n`,
    "utf8",
  );
  const guides = new GuideSet({
    stateDir,
    guides: { core: { description: "Core guide", command: process.execPath, args: [script] } },
    definedIn: join(base, "config.json"),
  });
  const catalog = defaultCatalog();
  const reg = catalog.withGuide(catalog.base, true);
  const ran = () => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);
  return { base, stateDir, projectRoot, script, marker, guides, reg, ran };
}

function modeProvider(turns: ReturnType<typeof stubTurn>[]): Provider {
  const script = createStubProvider(turns);
  return {
    id: "guide-mode-test",
    capabilities: script.capabilities,
    send(req, signal) {
      if (req.toolNames.length === 0 && JSON.stringify(req.body).includes("You check a skill file")) {
        return (async function* (): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: '{"findings":[]}' };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1, priceUsd: 0 } };
          yield { type: "finish", reason: "stop" };
        })();
      }
      return script.send(req, signal);
    },
  };
}

function expectCommandCard(cardText: string, s: { script: string }) {
  const exeName = process.execPath.split(/[\\/]/).pop()!;
  expect(cardText).toContain("Command:");
  expect(cardText).toContain(exeName);
  expect(cardText).toContain("guide.js");
  expect(cardText).toContain("It runs with your full rights.");
}

function guideCall() {
  return stubTurn({ calls: [{ name: "guide", args: { name: "core" } }] });
}

function done() {
  return stubTurn({ text: "done", control: { stopReason: "completed" } });
}

function graph(id: string, tier: "direct" | "auto" = "direct") {
  return buildReActGraph({
    id,
    tier,
    planEnvelope: { allowedTools: ["guide"], maxEffectClass: "process_spawn", allowOutsideRoot: false },
  });
}

function toolResults(db: ReturnType<typeof openLog>, runId: string) {
  return projectedTranscript(db, runId)
    .map((r) => loadTranscriptItem(db, r.blob_ref))
    .filter((i): i is Extract<typeof i, { kind: "tool_result" }> => i.kind === "tool_result");
}

function outsidePayload(events: Array<{ kind: string; payload: string }>, kind: string) {
  return events
    .filter((e) => e.kind === kind)
    .map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

describe("guide open approval by mode", () => {
  test("build attended asks once with the exact command card, then approves and runs both opens", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const provider = modeProvider([guideCall(), guideCall(), done()]);
      const shared = {
        mode: "build" as const,
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: true,
        envelopeDefersToTable: true,
        permissions: effectivePermissions(undefined, undefined),
        provider,
        registry: s.reg,
        guides: s.guides,
      };
      const paused = await runGraph(db, "r-build", graph("r-build"), shared);
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-ask");
      expect(s.ran()).toBe(0);
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);

      const pausedPayload = outsidePayload(paused.events, "run.paused").at(-1)!;
      const outside = pausedPayload["outsideItem"] as OutsideItemRef;
      expect(outside.kind).toBe("guide");
      expect(outside.name).toBe("core");
      expect(outside.hash).toMatch(/^[0-9a-f]{64}$/);
      const cardText = ((pausedPayload["card"] as string[]) ?? []).join("\n");
      expect(cardText).toContain("guide core");
      expectCommandCard(cardText, s);
      expect(extractPendingAsk(db, "r-build")!.outsideItem).toEqual(outside);

      const resumed = await resumeGraph(db, "r-build", {
        ...shared,
        humanApprovalId: "h-yes",
        outsideApprover: humanAdmin,
      });
      expect(resumed.status).toBe("succeeded");
      expect(s.ran()).toBe(2);
      expect(new OutsideApprovals(s.stateDir).isApproved("guide", "core", outside.hash)).toBe(true);
      expect(resumed.events.filter((e) => e.kind === "run.paused")).toHaveLength(1);
      expect(toolResults(db, "r-build").filter((r) => r.ok && r.content.includes("GUIDE_OUTPUT"))).toHaveLength(2);
    } finally {
      db.close();
      await s.guides.close();
    }
  });

  test("an ordinary yes to an ask rule on guide does not approve the guide", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const provider = modeProvider([guideCall(), done()]);
      const shared = {
        mode: "build" as const,
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: true,
        envelopeDefersToTable: true,
        permissions: effectivePermissions({ permissions: { build: { cmd: "ask" } } }, undefined),
        provider,
        registry: s.reg,
        guides: s.guides,
      };
      const first = await runGraph(db, "r-two", graph("r-two"), shared);
      expect(first.pauseReason).toBe("awaiting-ask");
      expect(extractPendingAsk(db, "r-two")!.outsideItem).toBeUndefined();
      expect(s.ran()).toBe(0);

      const second = await resumeGraph(db, "r-two", { ...shared, humanApprovalId: "h-1", outsideApprover: humanAdmin });
      expect(second.status).toBe("paused");
      expect(extractPendingAsk(db, "r-two")!.outsideItem?.kind).toBe("guide");
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);
      expect(s.ran()).toBe(0);

      const third = await resumeGraph(db, "r-two", { ...shared, humanApprovalId: "h-2", outsideApprover: humanAdmin });
      expect(third.status).toBe("succeeded");
      expect(s.ran()).toBe(1);
      expect(new OutsideApprovals(s.stateDir).list().map((a) => [a.kind, a.name])).toEqual([["guide", "core"]]);
      expect(toolResults(db, "r-two").some((r) => r.ok && r.content.includes("GUIDE_OUTPUT"))).toBe(true);
    } finally {
      db.close();
      await s.guides.close();
    }
  });

  test("listing and unknown names need no approval and start nothing", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const provider = modeProvider([
        stubTurn({ calls: [{ name: "guide", args: {} }] }),
        stubTurn({ calls: [{ name: "guide", args: { name: "nope" } }] }),
        done(),
      ]);
      const res = await runGraph(db, "r-list", graph("r-list"), {
        mode: "build",
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: true,
        envelopeDefersToTable: true,
        permissions: effectivePermissions(undefined, undefined),
        provider,
        registry: s.reg,
        guides: s.guides,
      });
      expect(res.status).toBe("succeeded");
      expect(res.events.filter((e) => e.kind === "run.paused" || e.kind === "action.held")).toEqual([]);
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);
      expect(s.ran()).toBe(0);
      const results = toolResults(db, "r-list");
      expect(results.some((r) => r.ok && r.content.includes("<untrusted-guides>") && r.content.includes("- core: Core guide"))).toBe(true);
      expect(results.some((r) => !r.ok && r.content.includes('unknown guide "nope"'))).toBe(true);
    } finally {
      db.close();
      await s.guides.close();
    }
  });

  test("smart attended holds an unapproved guide for a person and the run goes on", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const provider = modeProvider([guideCall(), done()]);
      const res = await runGraph(db, "r-smart", graph("r-smart"), {
        mode: "build",
        smart: true,
        holdAsks: () => true,
        envelopeDefersToTable: true,
        permissions: effectivePermissions(undefined, undefined),
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: true,
        provider,
        registry: s.reg,
        guides: s.guides,
      });
      expect(res.status).toBe("succeeded");
      expect(s.ran()).toBe(0);
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);
      expect(res.events.filter((e) => e.kind === "run.paused")).toEqual([]);
      const held = outsidePayload(res.events, "action.held");
      expect(held).toHaveLength(1);
      expect(held[0]!["tool"]).toBe("guide");
      expect((held[0]!["outsideItem"] as OutsideItemRef).kind).toBe("guide");
      expectCommandCard(((held[0]!["card"] as string[]) ?? []).join("\n"), s);
    } finally {
      db.close();
      await s.guides.close();
    }
  });

  test("auto attended keeps an unapproved guide off with one warning and the run goes on", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const provider = modeProvider([guideCall(), guideCall(), done()]);
      const res = await runGraph(db, "r-auto", graph("r-auto", "auto"), {
        mode: "build",
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: true,
        envelopeDefersToTable: true,
        permissions: effectivePermissions(undefined, undefined),
        provider,
        registry: s.reg,
        guides: s.guides,
      });
      expect(res.status).toBe("succeeded");
      expect(s.ran()).toBe(0);
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);
      expect(res.events.filter((e) => e.kind === "run.paused" || e.kind === "action.held")).toEqual([]);
      const warns = res.events.filter((e) => e.kind === "loop.warn" && e.payload.includes("outside_item_needs_approval"));
      expect(warns).toHaveLength(1);
      expect(warns[0]!.payload).toContain("koichi outside approve guide core");
      expect(warns[0]!.payload).toContain('"kind":"guide"');
      const results = toolResults(db, "r-auto");
      expect(results.filter((r) => !r.ok && r.content.includes("koichi outside approve guide core")).length).toBe(2);
    } finally {
      db.close();
      await s.guides.close();
    }
  });

  test("plan mode denies the guide tool and never starts the program", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const provider = modeProvider([guideCall(), done()]);
      const res = await runGraph(db, "r-plan", graph("r-plan"), {
        mode: "plan",
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: true,
        envelopeDefersToTable: true,
        permissions: effectivePermissions(undefined, undefined),
        provider,
        registry: s.reg,
        guides: s.guides,
      });
      expect(res.status).toBe("succeeded");
      expect(s.ran()).toBe(0);
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);
      expect(res.events.filter((e) => e.kind === "run.paused" || e.kind === "action.held")).toEqual([]);
      expect(toolResults(db, "r-plan").some((r) => !r.ok && r.content.includes("plan mode"))).toBe(true);
    } finally {
      db.close();
      await s.guides.close();
    }
  });

  test("unattended run skips an unapproved guide with a warning and no ask", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const provider = modeProvider([guideCall(), done()]);
      const res = await runGraph(db, "r-unattended", graph("r-unattended"), {
        mode: "build",
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: false,
        provider,
        registry: s.reg,
        guides: s.guides,
      });
      expect(res.status).toBe("succeeded");
      expect(s.ran()).toBe(0);
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);
      expect(res.events.filter((e) => e.kind === "run.paused" || e.kind === "action.held")).toEqual([]);
      expect(toolResults(db, "r-unattended").some((r) => !r.ok && r.content.includes("koichi outside approve guide core"))).toBe(true);
    } finally {
      db.close();
      await s.guides.close();
    }
  });

  test("approval removed between two opens stops the second start", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const firstProvider = modeProvider([guideCall(), done()]);
      const shared = {
        mode: "build" as const,
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: true,
        envelopeDefersToTable: true,
        permissions: effectivePermissions(undefined, undefined),
        registry: s.reg,
        guides: s.guides,
      };
      const first = await runGraph(db, "r-rem-1", graph("r-rem-1"), { ...shared, provider: firstProvider });
      expect(first.status).toBe("paused");
      const approved = await resumeGraph(db, "r-rem-1", { ...shared, provider: firstProvider, humanApprovalId: "h-1", outsideApprover: humanAdmin });
      expect(approved.status).toBe("succeeded");
      expect(s.ran()).toBe(1);
      expect(new OutsideApprovals(s.stateDir).list()).toHaveLength(1);

      new OutsideApprovals(s.stateDir).remove("guide", "core");
      const secondProvider = modeProvider([guideCall(), done()]);
      const second = await runGraph(db, "r-rem-2", graph("r-rem-2"), { ...shared, provider: secondProvider });
      expect(second.status).toBe("paused");
      expect(second.pauseReason).toBe("awaiting-ask");
      expect(s.ran()).toBe(1);
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);
    } finally {
      db.close();
      await s.guides.close();
    }
  });

  test("program changed on disk between two opens asks again before starting", async () => {
    const s = setupGuide();
    const db = openLog(":memory:");
    try {
      const firstProvider = modeProvider([guideCall(), done()]);
      const shared = {
        mode: "build" as const,
        projectRoot: s.projectRoot,
        stateDir: s.stateDir,
        attended: true,
        envelopeDefersToTable: true,
        permissions: effectivePermissions(undefined, undefined),
        registry: s.reg,
        guides: s.guides,
      };
      const first = await runGraph(db, "r-edit-1", graph("r-edit-1"), { ...shared, provider: firstProvider });
      expect(first.status).toBe("paused");
      const firstHash = (outsidePayload(first.events, "run.paused").at(-1)!["outsideItem"] as OutsideItemRef).hash;
      const approved = await resumeGraph(db, "r-edit-1", { ...shared, provider: firstProvider, humanApprovalId: "h-1", outsideApprover: humanAdmin });
      expect(approved.status).toBe("succeeded");
      expect(s.ran()).toBe(1);

      writeFileSync(
        s.script,
        `require("node:fs").appendFileSync(${JSON.stringify(s.marker)}, "ran\\n"); console.log("GUIDE_V2");\n`,
        "utf8",
      );
      const secondProvider = modeProvider([guideCall(), done()]);
      const second = await runGraph(db, "r-edit-2", graph("r-edit-2"), { ...shared, provider: secondProvider });
      expect(second.status).toBe("paused");
      const secondOutside = outsidePayload(second.events, "run.paused").at(-1)!["outsideItem"] as OutsideItemRef;
      expect(secondOutside.hash).not.toBe(firstHash);
      expect(s.ran()).toBe(1);
      const cardText = ((outsidePayload(second.events, "run.paused").at(-1)!["card"] as string[]) ?? []).join("\n");
      expect(cardText).toContain("Changed since your last yes");

      const resumed = await resumeGraph(db, "r-edit-2", { ...shared, provider: secondProvider, humanApprovalId: "h-2", outsideApprover: humanAdmin });
      expect(resumed.status).toBe("succeeded");
      expect(s.ran()).toBe(2);
      expect(toolResults(db, "r-edit-2").some((r) => r.ok && r.content.includes("GUIDE_V2"))).toBe(true);
    } finally {
      db.close();
      await s.guides.close();
    }
  });
});
