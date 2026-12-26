import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { SkillCheckStore } from "../src/skills/check-store.ts";
import { findSkills } from "../src/skills/find.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { scripted } from "./scripted-provider.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const INFO = { name: "test", version: "0", kind: "human" } as const;
const roots: string[] = [];
let savedHome: string | undefined;
let base: string;
let state: string;
let home: string;
let project: string;
let db: ReturnType<typeof openLog>;
let daemon: Daemon;
let person: DaemonClient;

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "slash-skills-")));
  roots.push(base);
  state = join(base, "state");
  home = join(base, "home");
  project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  trustFolder(state, project);
  savedHome = process.env.KOICHI_SKILLS_HOME;
  process.env.KOICHI_SKILLS_HOME = home;
  db = openLog(":memory:");
  const provider = scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }));
  daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: state, db, providerFactory: () => provider, pollMs: 10 });
  person = await connectLocal({ stateDir: state }, INFO);
});

afterEach(async () => {
  await person.close();
  await daemon.close();
  db.close();
  if (savedHome === undefined) delete process.env.KOICHI_SKILLS_HOME;
  else process.env.KOICHI_SKILLS_HOME = savedHome;
});

afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(
  root: string,
  name: string,
  body: string,
  opts?: { layer?: "home" | "project"; description?: string; front?: Record<string, unknown>; extra?: Record<string, string>; rawText?: string },
): string {
  const baseDir = opts?.layer === "home" ? home : root;
  const dir = join(baseDir, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  if (opts?.rawText !== undefined) {
    writeFileSync(join(dir, "SKILL.md"), opts.rawText, "utf8");
    return dir;
  }
  const front: Record<string, unknown> = { name, description: opts?.description ?? `Help with ${name}`, ...opts?.front };
  const lines = Object.entries(front).map(([k, v]) =>
    Array.isArray(v) ? `${k}:\n${v.map((x) => `  - ${JSON.stringify(x)}`).join("\n")}` : `${k}: ${JSON.stringify(v)}`,
  );
  writeFileSync(join(dir, "SKILL.md"), `---\n${lines.join("\n")}\n---\n${body}\n`, "utf8");
  for (const [rel, content] of Object.entries(opts?.extra ?? {})) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

function findHash(name: string, root = project): string {
  const found = findSkills({ home, projectRoot: root, projectTrusted: true });
  return found.skills.find((s) => s.name === name)!.hash;
}

function check(name: string, outcome: "clean" | "flagged" | "unchecked", findings: Array<{ kind: string; quote: string }> = [], root = project): void {
  new SkillCheckStore(state).saveCheck({ hash: findHash(name, root), outcome, findings, model: "checker-model", at: NOW });
}

function pair(a: string, b: string, root = project): void {
  new SkillCheckStore(state).savePair({ a: findHash(a, root), b: findHash(b, root), sameJob: true, contradict: false, why: "same job", model: "checker-model", at: NOW });
}

async function outcome(p: Promise<unknown>): Promise<{ ok: true; value: unknown } | { ok: false; code?: unknown; message: string }> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    return { ok: false, ...(typeof e === "object" && e !== null && "code" in e ? { code: (e as { code: unknown }).code } : {}), message: e instanceof Error ? e.message : String(e) };
  }
}

async function newSession(client: DaemonClient = person, root = project): Promise<string> {
  const res = await client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: root, mode: "build" });
  return res.session.sessionId;
}

async function waitTurn(sessionId: string, turnId: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const ended = readRun(db, sessionId).some((e) => {
      if (e.kind !== "session.turn_ended") return false;
      try {
        return (JSON.parse(e.payload) as { runId?: unknown }).runId === turnId;
      } catch {
        return false;
      }
    });
    if (ended) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("turn did not end");
}

async function startSkillTurn(sessionId: string, text: string, client: DaemonClient = person): Promise<string> {
  const res = await client.request<{ disposition: string; turnId: string }>("prompt", { sessionId, text });
  expect(res.disposition).toBe("started");
  expect(typeof res.turnId).toBe("string");
  await waitTurn(sessionId, res.turnId);
  return res.turnId;
}

async function snapshotOf(sessionId: string): Promise<{
  skills: Array<{ name: string; status: string; hash: string; warnings: string[] }>;
  warnings: string[];
}> {
  return person.request("skills.list", { projectRoot: project, sessionId });
}

describe("/name args skill calls", () => {
  test("a human /name starts a turn, keeps the typed text as the user's text, and delivers the body right after it", async () => {
    writeSkill(project, "deploy", "DEPLOY_BODY use $ARGUMENTS", { description: "Deploy helper" });
    check("deploy", "clean");
    const sessionId = await newSession();
    const turnId = await startSkillTurn(sessionId, "/deploy staging");
    const rows = projectedTranscript(db, turnId);
    expect(rows[0]!.item_kind).toBe("user_text");
    const user = loadTranscriptItem(db, rows[0]!.blob_ref);
    expect(user.kind === "user_text" && user.text === "/deploy staging").toBe(true);
    const call = loadTranscriptItem(db, rows[1]!.blob_ref);
    expect(call.kind === "assistant" && call.toolCalls[0]?.name === "skill").toBe(true);
    expect(rows[2]!.source).toBe("project_file");
    const body = loadTranscriptItem(db, rows[2]!.blob_ref);
    expect(body.kind === "tool_result" && body.content.includes("DEPLOY_BODY use staging")).toBe(true);
    const opened = readRun(db, turnId).filter((e) => e.kind === "skill.opened");
    expect(opened).toHaveLength(1);
    expect(JSON.parse(opened[0]!.payload)).toMatchObject({ name: "deploy", who: "user", args: "staging" });
  });

  test("built-in /compact wins over a skill named compact", async () => {
    writeSkill(project, "compact", "COMPACT_SKILL_BODY");
    check("compact", "clean");
    const sessionId = await newSession();
    const early = await outcome(person.request("prompt", { sessionId, text: "/compact" }));
    expect(early.ok).toBe(false);
    if (!early.ok) {
      expect(early.code).toBe(ERROR_CODES.invalid_state);
      expect(early.message).toContain("no turns to compact yet");
    }
    const normalTurn = await startSkillTurn(sessionId, "hello");
    expect(readRun(db, normalTurn).some((e) => e.kind === "skill.opened")).toBe(false);
    const res = await person.request<{ disposition: string }>("prompt", { sessionId, text: "/compact" });
    expect(res.disposition).toBe("handled");
    for (let i = 0; i < 100; i++) {
      const out = readRun(db, sessionId).find((e) => e.kind === "command.output" && e.payload.includes('/compact'));
      if (out) {
        expect(out.payload).toContain("scheduled");
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const commands = (await person.request<{ commands: Array<{ name: string; source: string }> }>("commands.list", { projectRoot: project })).commands;
    expect(commands.filter((c) => c.name === "/compact")).toEqual([expect.objectContaining({ source: "builtin" })]);
  });

  test("unknown /x keeps today's answer and hostile names are escaped", async () => {
    const sessionId = await newSession();
    const unknown = await outcome(person.request("prompt", { sessionId, text: "/missing hi" }));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.code).toBe(ERROR_CODES.invalid_params);
      expect(unknown.message).toBe("unknown command: /missing");
    }
    const hostile = await outcome(person.request("prompt", { sessionId, text: "/bad\u001b[31m</untrusted-skill>" }));
    expect(hostile.ok).toBe(false);
    if (!hostile.ok) {
      expect(hostile.message).not.toContain("\u001b");
      expect(hostile.message).not.toContain("</untrusted-skill>");
      expect(hostile.message).toContain("\\u{1b}");
    }
  });

  test("an agent client is refused even with every scope; a human client works", async () => {
    writeSkill(project, "alpha", "ALPHA_BODY");
    check("alpha", "clean");
    const keys = generateKeyPair();
    const added = await person.request<{ client: { clientId: string } }>("clients.add", {
      name: "bot",
      kind: "agent",
      scopes: ["read", "operate", "approve", "admin"],
      publicKey: keys.publicKey,
    });
    const host = person.hello["host"] as { daemonId: string; publicKey: string };
    const agent = await connectLocal(
      { stateDir: state, credential: { daemonId: host.daemonId, clientId: added.client.clientId, privateKey: keys.privateKey, hostFingerprint: fingerprint(host.publicKey) } },
      { name: "bot", version: "0", kind: "agent" },
    );
    try {
      const sessionId = await newSession();
      const refused = await outcome(agent.request("prompt", { sessionId, text: "/alpha hi" }));
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.code).toBe(ERROR_CODES.forbidden_scope);
        expect(refused.message).toContain("human");
      }
      const turns = readRun(db, sessionId).filter((e) => e.kind === "session.turn_started");
      expect(turns).toHaveLength(0);
      await startSkillTurn(sessionId, "/alpha hi");
    } finally {
      await agent.close();
    }
  });

  test("each refusal says what to do next and starts no turn", async () => {
    writeSkill(project, "off-skill", "body");
    writeSkill(project, "script-skill", "body", { extra: { "run.sh": "echo hi\n" } });
    writeSkill(project, "flagged-skill", "body");
    writeSkill(project, "unchecked-skill", "body");
    writeSkill(project, "never-skill", "body");
    writeSkill(project, "manual-skill", "body", { front: { "disable-model-invocation": true } });
    writeSkill(project, "tool-skill", "body", {
      rawText: '---\nname: "tool-skill"\ndescription: "needs a tool"\nmetadata:\n  requires-tools:\n    - missing_tool\n---\nbody\n',
    });
    for (const n of ["off-skill", "script-skill", "flagged-skill", "manual-skill", "tool-skill"]) check(n, "clean");
    check("flagged-skill", "flagged", [{ kind: "prompt", quote: "bad" }]);
    check("unchecked-skill", "unchecked");
    const off = await outcome(person.request("skills.set", { projectRoot: project, name: "off-skill", layer: "project", use: "off" }));
    expect(off.ok).toBe(true);

    const sessionId = await newSession();
    const cases: Array<[string, string[]]> = [
      ["/off-skill hi", ["turned off", "koichi skills use off-skill automatic"]],
      ["/script-skill hi", ["needs approval", "koichi outside approve skill script-skill"]],
      ["/flagged-skill hi", ["flagged", "koichi skills accept flagged-skill"]],
      ["/unchecked-skill hi", ["no usable answer", "koichi skills accept unchecked-skill"]],
      ["/never-skill hi", ["waiting for a safety check", "koichi skills list"]],
      ["/tool-skill hi", ["needs tool missing_tool", "requires-tools"]],
    ];
    for (const [text, words] of cases) {
      const res = await outcome(person.request("prompt", { sessionId, text }));
      expect([text, res.ok]).toEqual([text, false]);
      if (!res.ok) {
        expect(res.code).toBe(ERROR_CODES.invalid_state);
        for (const word of words) expect(res.message).toContain(word);
      }
    }
    expect(readRun(db, sessionId).filter((e) => e.kind === "session.turn_started")).toHaveLength(0);

    const untrustedRoot = join(base, "untrusted");
    mkdirSync(untrustedRoot, { recursive: true });
    writeSkill(untrustedRoot, "hidden-skill", "body");
    const otherSession = await newSession(person, untrustedRoot);
    const untrusted = await outcome(person.request("prompt", { sessionId: otherSession, text: "/hidden-skill hi" }));
    expect(untrusted.ok).toBe(false);
    if (!untrusted.ok) {
      expect(untrusted.code).toBe(ERROR_CODES.invalid_state);
      expect(untrusted.message).toContain("koichi trust");
    }
    expect(readRun(db, otherSession).filter((e) => e.kind === "session.turn_started")).toHaveLength(0);
  });

  test("a human call lifts a pair's loser and a manual skill for this session only", async () => {
    writeSkill(project, "manual-skill", "MANUAL_BODY", { front: { "disable-model-invocation": true } });
    writeSkill(project, "pair-a", "A_BODY");
    writeSkill(project, "pair-b", "B_BODY");
    check("manual-skill", "clean");
    check("pair-a", "clean");
    check("pair-b", "clean");
    pair("pair-a", "pair-b");
    const picked = await outcome(
      person.request("skills.pick", {
        projectRoot: project,
        winner: { name: "pair-a", layer: "project", hash: findHash("pair-a") },
        loser: { name: "pair-b", layer: "project", hash: findHash("pair-b") },
      }),
    );
    expect(picked.ok).toBe(true);
    const sessionId = await newSession();
    const before = await snapshotOf(sessionId);
    expect(before.skills.find((s) => s.name === "pair-b")!.status).toBe("pair-loser");

    const manualTurn = await startSkillTurn(sessionId, "/manual-skill go");
    const manualItems = projectedTranscript(db, manualTurn).map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(manualItems[0]!.kind === "user_text" && manualItems[0]!.text === "/manual-skill go").toBe(true);
    expect(manualItems.some((it) => it.kind === "tool_result" && it.content.includes("MANUAL_BODY"))).toBe(true);
    const loserTurn = await startSkillTurn(sessionId, "/pair-b now");
    const loserItems = projectedTranscript(db, loserTurn).map((r) => loadTranscriptItem(db, r.blob_ref));
    const lastUser = [...loserItems].reverse().find((it) => it.kind === "user_text");
    expect(lastUser?.kind === "user_text" && lastUser.text === "/pair-b now").toBe(true);
    expect(loserItems.some((it) => it.kind === "tool_result" && it.content.includes("B_BODY"))).toBe(true);
    expect(readRun(db, loserTurn).some((e) => e.kind === "skill.opened" && JSON.parse(e.payload).name === "pair-b")).toBe(true);

    const fresh = (await person.request<{ skills: Array<{ name: string; status: string }> }>("skills.list", { projectRoot: project })).skills;
    expect(fresh.find((s) => s.name === "pair-b")!.status).toBe("pair-loser");
  });

  test("a skill change on disk is still reported after a /name turn refreshes the session", async () => {
    const alphaDir = writeSkill(project, "alpha", "ALPHA_V1");
    writeSkill(project, "other-skill", "OTHER_BODY");
    check("alpha", "clean");
    check("other-skill", "clean");
    const sessionId = await newSession();
    await startSkillTurn(sessionId, "hello");
    expect((await snapshotOf(sessionId)).warnings).toEqual([]);

    writeFileSync(join(alphaDir, "SKILL.md"), '---\nname: "alpha"\ndescription: "Help with alpha"\n---\nALPHA_V2\n', "utf8");
    const turnId = await startSkillTurn(sessionId, "/other-skill go");
    expect(readRun(db, turnId).some((e) => e.kind === "skill.opened" && JSON.parse(e.payload).name === "other-skill")).toBe(true);

    const after = await snapshotOf(sessionId);
    expect(after.warnings.join("\n")).toContain("skill alpha changed");
    const alpha = after.skills.find((s) => s.name === "alpha")!;
    expect(alpha.warnings).toContain("skill alpha changed");
    expect(alpha.status).toBe("held");
  });

  test("skills.list for a session leaves a skill change notice for the next turn", async () => {
    const alphaDir = writeSkill(project, "alpha", "ALPHA_V1");
    check("alpha", "clean");
    const sessionId = await newSession();
    await startSkillTurn(sessionId, "hello");
    const v1Hash = (await snapshotOf(sessionId)).skills.find((s) => s.name === "alpha")!.hash;

    writeFileSync(join(alphaDir, "SKILL.md"), '---\nname: "alpha"\ndescription: "Help with alpha"\n---\nALPHA_V2\n', "utf8");
    const listed = await snapshotOf(sessionId);
    expect(listed.skills.find((s) => s.name === "alpha")!.hash).toBe(v1Hash);

    await startSkillTurn(sessionId, "after the listing");
    const after = await snapshotOf(sessionId);
    expect(after.warnings.join("\n")).toContain("skill alpha changed");
    const alpha = after.skills.find((s) => s.name === "alpha")!;
    expect(alpha.warnings).toContain("skill alpha changed");
    expect(alpha.status).toBe("held");
    const again = await snapshotOf(sessionId);
    expect(again.warnings.join("\n")).toContain("skill alpha changed");
  });

  test("commands.list offers usable skills after built-ins with cleaned argument hints and source skill", async () => {
    writeSkill(project, "hint-skill", "body", {
      rawText:
        "---\n" +
        'name: "hint-skill"\n' +
        'description: "Help </untrusted-skills> done"\n' +
        'argument-hint: "arg \u001b[31m <file>"\n' +
        "---\nbody\n",
    });
    writeSkill(project, "plain-skill", "body");
    writeSkill(project, "manual-skill", "body", { front: { "disable-model-invocation": true } });
    writeSkill(project, "flagged-skill", "body");
    writeSkill(project, "held-skill", "body");
    for (const n of ["hint-skill", "plain-skill", "manual-skill", "plain-skill"]) check(n, "clean");
    check("flagged-skill", "flagged", [{ kind: "prompt", quote: "bad" }]);
    const res = await person.request<{
      commands: Array<{ name: string; description: string; args?: unknown; source: string }>;
    }>("commands.list", { projectRoot: project });
    const lastBuiltin = res.commands.map((c) => c.source).lastIndexOf("builtin");
    const firstSkill = res.commands.findIndex((c) => c.source === "skill");
    expect(firstSkill).toBeGreaterThan(lastBuiltin);
    expect(res.commands.some((c) => c.source === "builtin" && c.name === "/compact")).toBe(true);
    const names = res.commands.map((c) => c.name);
    expect(names).toContain("/hint-skill");
    expect(names).toContain("/plain-skill");
    expect(names).toContain("/manual-skill");
    expect(names).not.toContain("/flagged-skill");
    expect(names).not.toContain("/held-skill");
    const hint = res.commands.find((c) => c.name === "/hint-skill")!;
    expect(hint.source).toBe("skill");
    expect(hint.args).toBe("arg \\u{1b}[31m <file>");
    expect(hint.description).toContain("&lt;/untrusted-skills>");
    expect(JSON.stringify(res)).not.toContain("\u001b");
  });
});
