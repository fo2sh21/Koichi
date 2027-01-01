import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { projectConfigPath } from "../src/config/operator.ts";
import { appendEvent, startRun } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { respondApproval } from "../src/daemon/sessions/approvals.ts";
import { heldNote } from "../src/daemon/sessions/held-note.ts";
import { wasOutsideItemRefused } from "../src/graph/engine/outside-open-ask.ts";
import { argHash } from "../src/gateway/grants.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { heldSession, stamp } from "./daemon-held-fixture.ts";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

async function session(...args: Parameters<typeof heldSession>) {
  const s = await heldSession(...args);
  open.push(s);
  return s;
}

function writeHookFiles(stateDir: string, projectRoot: string) {
  trustFolder(stateDir, projectRoot);
  const userScript = join(stateDir, "user-notify.js");
  writeFileSync(userScript, "process.exit(0);\n", "utf8");
  const userCfg = userConfigPathForState(stateDir);
  mkdirSync(dirname(userCfg), { recursive: true });
  writeFileSync(
    userCfg,
    JSON.stringify({
      hooks: {
        unote: { job: "notify", command: process.execPath, args: [userScript], on: ["settled"] },
      },
    }),
    "utf8",
  );
  const projCfg = projectConfigPath(projectRoot);
  mkdirSync(dirname(projCfg), { recursive: true });
  const tinyCmd =
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe")
      : "/bin/echo";
  const tinyArgs = process.platform === "win32" ? [] : ["ok"];
  writeFileSync(
    projCfg,
    JSON.stringify({
      hooks: {
        pnote: { job: "notify", command: tinyCmd, args: tinyArgs, on: ["settled"] },
      },
    }),
    "utf8",
  );
}

function insertHeldHook(
  s: Awaited<ReturnType<typeof heldSession>>,
  hookName: string,
  turnRunId: string,
) {
  const cfg = readHookConfig({ projectRoot: s.root, stateDir: s.stateDir })!;
  const def = cfg.hooks.find((h) => h.item.name === hookName)!;
  const card = itemCard(def.item, new OutsideApprovals(s.stateDir), { projectRoot: s.root });
  const ref = { kind: "hook" as const, name: hookName, hash: card.hash! };
  startRun(s.db, turnRunId);
  const prop = appendEvent(
    s.db,
    turnRunId,
    "tool.proposed",
    { nodeId: "loop-1", tool: "read_file", args: { path: "unrelated.txt" } },
    { actor: "model" },
  );
  appendEvent(
    s.db,
    turnRunId,
    "action.held",
    {
      nodeId: "loop-1",
      tool: "read_file",
      proposalId: prop.id,
      argHash: argHash("hook", { name: hookName, hash: ref.hash }),
      askKind: "tool",
      askScope: "always_ask_class",
      reason: card.lines.join("\n"),
      inProjectRoot: def.item.layer === "project",
      outsideItem: ref,
      card: [...card.lines],
    },
    { parentId: prop.id, actor: "kernel" },
  );
  return { ref, card };
}

describe("daemon held hook questions and outsideItems", () => {
  test("held hook yes approves user and project hooks without starting a run or adding a model note", async () => {
    const s = await session([[]]);
    writeHookFiles(s.stateDir, s.root);
    await s.turn("setup");
    const lastTurn = { runId: s.daemon.sessions.beginTurn(s.sessionId).runId };
    const { ref: userRef } = insertHeldHook(s, "unote", lastTurn.runId);
    const { ref: projRef } = insertHeldHook(s, "pnote", s.daemon.sessions.beginTurn(s.sessionId).runId);

    const list = await s.held();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ tool: "hook", state: "waiting", humanOnly: true });
    expect(String(list[0]!["title"])).toContain("unote");
    expect(String(list[0]!["detail"])).not.toContain("unrelated.txt");

    expect(await s.answer(list[0]!, "yes")).toBe("accepted");
    expect(await s.answer(list[1]!, "yes")).toBe("accepted");
    expect(s.events("held.started")).toHaveLength(0);
    expect(await s.held()).toHaveLength(0);

    const approvals = new OutsideApprovals(s.stateDir).list();
    expect(approvals.some((a) => a.kind === "hook" && a.name === "unote" && a.hash === userRef.hash)).toBe(true);
    expect(approvals.some((a) => a.kind === "hook" && a.name === "pnote" && a.hash === projRef.hash)).toBe(true);

    const note = heldNote(
      { db: s.db, stateDir: s.stateDir, sessions: s.daemon.sessions } as unknown as Parameters<typeof heldNote>[0],
      s.daemon.sessions.get(s.sessionId)!,
      "next-run",
    );
    expect(note).toBeUndefined();
    expect(s.events("held.reported")).toHaveLength(0);
  });

  test("held hook no records refusal without starting a run or adding a model note", async () => {
    const s = await session([[]]);
    writeHookFiles(s.stateDir, s.root);
    await s.turn("setup");
    const lastTurn = { runId: s.daemon.sessions.beginTurn(s.sessionId).runId };
    const { ref } = insertHeldHook(s, "unote", lastTurn.runId);

    const [listed] = await s.held();
    expect(await s.answer(listed!, "no", { reason: "not now" })).toBe("accepted");
    expect(s.events("held.started")).toHaveLength(0);
    expect(await s.held()).toHaveLength(0);
    expect(wasOutsideItemRefused(s.db, s.sessionId, lastTurn.runId, "hook", "unote", ref.hash)).toBe(true);

    const note = heldNote(
      { db: s.db, stateDir: s.stateDir, sessions: s.daemon.sessions } as unknown as Parameters<typeof heldNote>[0],
      s.daemon.sessions.get(s.sessionId)!,
      "next-run",
    );
    expect(note).toBeUndefined();
  });

  test("mix of held hook question and normal held call still runs the normal call only", async () => {
    const s = await session([[stamp("ran.txt")], []]);
    writeHookFiles(s.stateDir, s.root);
    await s.turn("go");
    const lastTurn = { runId: s.daemon.sessions.beginTurn(s.sessionId).runId };
    insertHeldHook(s, "unote", lastTurn.runId);

    const list = await s.held();
    expect(list).toHaveLength(3);
    const normal = list.find((h) => h["tool"] === "run_cmd")!;
    const hooks = list.filter((h) => h["tool"] === "hook");
    expect(hooks.map((h) => h["title"]).sort()).toEqual(["Hook pnote needs approval", "Hook unote needs approval"]);
    for (const hook of hooks) {
      expect(await s.answer(hook, "yes")).toBe("accepted");
    }
    expect(s.events("held.started")).toHaveLength(0);

    expect(await s.answer(normal, "yes")).toBe("accepted");
    await s.until((i) => i["type"] === "turn.ended" && i["status"] === "succeeded");
    expect(existsSync(join(s.root, "ran.txt"))).toBe(true);
    expect(s.events("held.started")).toHaveLength(1);
  });

  test("approvals.ts finds both user and project hooks when approving a hook card", async () => {
    const s = await session([[]]);
    writeHookFiles(s.stateDir, s.root);
    const rec = s.daemon.sessions.get(s.sessionId)!;
    const cfg = readHookConfig({ projectRoot: s.root, stateDir: s.stateDir })!;
    const projHook = cfg.hooks.find((h) => h.item.name === "pnote")!;
    const projCard = itemCard(projHook.item, new OutsideApprovals(s.stateDir), { projectRoot: s.root });
    const runId = s.daemon.sessions.beginTurn(s.sessionId).runId;
    startRun(s.db, runId);
    rec.turn = {
      runId,
      controller: new AbortController(),
      phase: "waiting",
      pendingAsk: {
        askId: "ask-hook-1",
        kind: "tool",
        tool: "read_file",
        argHash: argHash("hook", { name: "pnote", hash: projCard.hash }),
        proposalEventId: 1,
        askScope: "always_ask_class",
        outsideItem: { kind: "hook", name: "pnote", hash: projCard.hash! },
      },
      execBase: { mode: "build", projectRoot: s.root, stateDir: s.stateDir },
      settled: Promise.resolve(),
    };
    const deps = {
      db: s.db,
      stateDir: s.stateDir,
      catalog: defaultCatalog(),
      sessions: s.daemon.sessions,
    } as unknown as Parameters<typeof respondApproval>[0];
    const ctx = {
      connectionId: "c1",
      channel: "pipe",
      client: { clientId: "h1", name: "owner", kind: "human", scopes: ["admin"], projects: [] },
    } as unknown as Parameters<typeof respondApproval>[2];
    const res = await respondApproval(
      deps,
      { sessionId: s.sessionId, askId: "ask-hook-1", argHash: rec.turn.pendingAsk!.argHash, decision: "once" },
      ctx,
    );
    expect(res.accepted).toBe(true);
    expect(new OutsideApprovals(s.stateDir).list().some((a) => a.kind === "hook" && a.name === "pnote")).toBe(true);
  });

  test("approvals.ts refuses session and session_grant on a hook card and never stores sessionAllows", async () => {
    const s = await session([[]]);
    writeHookFiles(s.stateDir, s.root);
    const rec = s.daemon.sessions.get(s.sessionId)!;
    const cfg = readHookConfig({ projectRoot: s.root, stateDir: s.stateDir })!;
    const projHook = cfg.hooks.find((h) => h.item.name === "pnote")!;
    const projCard = itemCard(projHook.item, new OutsideApprovals(s.stateDir), { projectRoot: s.root });
    const runId = s.daemon.sessions.beginTurn(s.sessionId).runId;
    startRun(s.db, runId);
    rec.turn = {
      runId,
      controller: new AbortController(),
      phase: "waiting",
      pendingAsk: {
        askId: "ask-hook-s",
        kind: "tool",
        tool: "read_file",
        argHash: argHash("hook", { name: "pnote", hash: projCard.hash }),
        proposalEventId: 1,
        askScope: "always_ask_class",
        outsideItem: { kind: "hook", name: "pnote", hash: projCard.hash! },
      },
      execBase: { mode: "build", projectRoot: s.root, stateDir: s.stateDir },
      settled: Promise.resolve(),
    };
    const deps = {
      db: s.db,
      stateDir: s.stateDir,
      catalog: defaultCatalog(),
      sessions: s.daemon.sessions,
    } as unknown as Parameters<typeof respondApproval>[0];
    const ctx = {
      connectionId: "c1",
      channel: "pipe",
      client: { clientId: "h1", name: "owner", kind: "human", scopes: ["admin"], projects: [] },
    } as unknown as Parameters<typeof respondApproval>[2];
    for (const decision of ["session", "session_grant"] as const) {
      let err: unknown;
      try {
        await respondApproval(
          deps,
          { sessionId: s.sessionId, askId: "ask-hook-s", argHash: rec.turn.pendingAsk!.argHash, decision },
          ctx,
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
    }
    expect(rec.sessionAllows.size).toBe(0);
    expect(rec.sessionGrants).toHaveLength(0);
  });
});
