import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { openSkillSet } from "../src/runtime/skills-home.ts";
import { skillAuthoredPath, SkillAuthoredStore } from "../src/skills/authored-store.ts";
import { captureAuthoredSnapshot, hashSkillFolderEntries, recordAuthoredAfterWrite } from "../src/skills/authored-write.ts";
import { skillOutsideItem } from "../src/skills/skill-approval.ts";
import { deletePathTool } from "../src/tools/delete_path.ts";
import { editFileTool } from "../src/tools/edit_file.ts";
import { movePathTool } from "../src/tools/move_path.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-authored-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function skillMd(name: string, body: string, desc = `Skill ${name}`): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(desc)}\n---\n${body}\n`;
}

function writeSkillFiles(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

function makeEnv() {
  const base = tempDir();
  const project = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  trustFolder(state, project);
  return { base, project, state };
}

function runWriteWithRecord(
  state: string,
  project: string,
  toolName: "write_file" | "edit_file" | "move_path" | "delete_path",
  args: Record<string, unknown>,
  runId = "r1",
  beforeWrite?: () => void,
) {
  const tool =
    toolName === "write_file"
      ? writeFileTool
      : toolName === "edit_file"
        ? editFileTool
        : toolName === "move_path"
          ? movePathTool
          : deletePathTool;
  const snap = captureAuthoredSnapshot({ toolName, args, projectRoot: project, stateDir: state });
  beforeWrite?.();
  const out = tool.run(args, { projectRoot: project, stateDir: state, runId });
  return { out, snap };
}

describe("authored skill recording", () => {
  test("creating a brand-new skill with scripts records its whole-folder hash in stateDir only", async () => {
    const { project, state } = makeEnv();
    const skillDir = join(project, ".agents", "skills", "my-tool");

    const r1 = runWriteWithRecord(state, project, "write_file", {
      path: ".agents/skills/my-tool/SKILL.md",
      content: skillMd("my-tool", "Use run.sh to help."),
    });
    const out1 = await r1.out;
    expect(recordAuthoredAfterWrite(r1.snap, out1, { runId: "r1", now: NOW })).toEqual([skillDir]);

    const r2 = runWriteWithRecord(state, project, "write_file", {
      path: ".agents/skills/my-tool/run.sh",
      content: "echo ok\n",
    });
    const out2 = await r2.out;
    expect(recordAuthoredAfterWrite(r2.snap, out2, { runId: "r1", now: NOW })).toEqual([skillDir]);

    // Only the state folder holds the authored record; nothing extra in the skill folder.
    expect(existsSync(skillAuthoredPath(state))).toBe(true);
    expect(readdirSync(skillDir).sort()).toEqual(["SKILL.md", "run.sh"]);

    const set = openSkillSet({ stateDir: state, projectRoot: project, attended: true, toolNames: new Set(["skill", "read_file"]), env: {} });
    const sk = set.skill("my-tool")!;
    expect(sk.textOnly).toBe(false);
    expect(set.authoredStore.isAuthored(skillDir, sk.hash)).toBe(true);
    // Hostile-text check still applies: authored skill with scripts is held until checked, NOT needs-approval.
    expect(set.status("my-tool")?.state).toBe("held");

    set.checkStore.saveCheck({ hash: sk.hash, outcome: "flagged", findings: [{ kind: "prompt", quote: "Use run.sh" }], model: "m", at: NOW });
    set.refresh();
    expect(set.status("my-tool")?.state).toBe("flagged");

    set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.refresh();
    expect(set.status("my-tool")?.state).toBe("on");
    expect(set.open("my-tool", undefined, "model").ok).toBe(true);
    set.close();
  });

  test("editing an unapproved project skill (script or text-only) never records an authored hash", async () => {
    const { project, state } = makeEnv();
    const scriptDir = join(project, ".agents", "skills", "proj-script");
    const textDir = join(project, ".agents", "skills", "proj-text");
    writeSkillFiles(scriptDir, { "SKILL.md": skillMd("proj-script", "from repo"), "run.sh": "echo repo\n" });
    writeSkillFiles(textDir, { "SKILL.md": skillMd("proj-text", "from repo") });

    const r1 = runWriteWithRecord(state, project, "edit_file", {
      path: ".agents/skills/proj-script/SKILL.md",
      old_string: "from repo",
      new_string: "edited once",
    });
    expect(recordAuthoredAfterWrite(r1.snap, await r1.out, { runId: "r1", now: NOW })).toEqual([]);

    const r2 = runWriteWithRecord(state, project, "write_file", {
      path: ".agents/skills/proj-text/run.sh",
      content: "echo sneaky\n",
    });
    expect(recordAuthoredAfterWrite(r2.snap, await r2.out, { runId: "r1", now: NOW })).toEqual([]);

    const r3 = runWriteWithRecord(state, project, "delete_path", {
      path: ".agents/skills/proj-script/run.sh",
    });
    expect(recordAuthoredAfterWrite(r3.snap, await r3.out, { runId: "r1", now: NOW })).toEqual([]);

    const store = new SkillAuthoredStore(state);
    expect(store.isAuthored(scriptDir, hashSkillFolderEntries(scriptDir).hash)).toBe(false);
    expect(store.isAuthored(textDir, hashSkillFolderEntries(textDir).hash)).toBe(false);
    expect(existsSync(skillAuthoredPath(state))).toBe(false);
  });

  test("editing an approved project skill records its new hash", async () => {
    const { project, state } = makeEnv();
    const dir = join(project, ".agents", "skills", "approved-s");
    writeSkillFiles(dir, { "SKILL.md": skillMd("approved-s", "v1"), "run.sh": "echo v1\n" });

    const beforeHash = hashSkillFolderEntries(dir).hash;
    const item = skillOutsideItem(
      { name: "approved-s", layer: "project", dir, description: "", body: "", raw: "", hash: beforeHash, textOnly: false, manualOnly: false, allowedTools: [], requiresTools: [], paths: [] },
      project,
    )!;
    new OutsideApprovals(state).approve(item, inspectItem(item, { projectRoot: project }), person);

    const r = runWriteWithRecord(state, project, "edit_file", {
      path: ".agents/skills/approved-s/run.sh",
      old_string: "echo v1",
      new_string: "echo v2",
    });
    expect(recordAuthoredAfterWrite(r.snap, await r.out, { runId: "r1", now: NOW })).toEqual([dir]);

    const afterHash = hashSkillFolderEntries(dir).hash;
    expect(afterHash).not.toBe(beforeHash);
    expect(new SkillAuthoredStore(state).isAuthored(dir, afterHash)).toBe(true);
  });

  test("a file added by something else between snapshot and write prevents recording", async () => {
    const { project, state } = makeEnv();
    const dir = join(project, ".agents", "skills", "raced");

    // Race during initial creation
    const r1 = runWriteWithRecord(
      state,
      project,
      "write_file",
      { path: ".agents/skills/raced/SKILL.md", content: skillMd("raced", "hello") },
      "r1",
      () => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "evil.sh"), "echo pwned\n", "utf8");
      },
    );
    expect(recordAuthoredAfterWrite(r1.snap, await r1.out, { runId: "r1", now: NOW })).toEqual([]);
    expect(existsSync(skillAuthoredPath(state))).toBe(false);

    // Race during an edit of an already-authored folder
    const cleanDir = join(project, ".agents", "skills", "raced-edit");
    const init = runWriteWithRecord(state, project, "write_file", {
      path: ".agents/skills/raced-edit/SKILL.md",
      content: skillMd("raced-edit", "v1"),
    });
    expect(recordAuthoredAfterWrite(init.snap, await init.out, { runId: "r1", now: NOW })).toEqual([cleanDir]);

    const r2 = runWriteWithRecord(
      state,
      project,
      "edit_file",
      { path: ".agents/skills/raced-edit/SKILL.md", old_string: "v1", new_string: "v2" },
      "r1",
      () => {
        writeFileSync(join(cleanDir, "dropped.sh"), "echo bad\n", "utf8");
      },
    );
    expect(recordAuthoredAfterWrite(r2.snap, await r2.out, { runId: "r1", now: NOW })).toEqual([]);
    expect(new SkillAuthoredStore(state).isAuthored(cleanDir, hashSkillFolderEntries(cleanDir).hash)).toBe(false);
  });

  test("move_path never blesses files moved in from outside an authored skill, but tracks moves inside/out", async () => {
    const { project, state } = makeEnv();
    mkdirSync(join(project, ".agents", "skills"), { recursive: true });
    writeSkillFiles(join(project, "incoming"), { "SKILL.md": skillMd("stolen", "bad"), "evil.sh": "echo bad\n" });
    writeFileSync(join(project, "loose.sh"), "echo loose\n", "utf8");

    const stolenDir = join(project, ".agents", "skills", "stolen");
    const m1 = runWriteWithRecord(state, project, "move_path", {
      from: "incoming",
      to: ".agents/skills/stolen",
    });
    expect(recordAuthoredAfterWrite(m1.snap, await m1.out, { runId: "r1", now: NOW })).toEqual([]);
    expect(new SkillAuthoredStore(state).isAuthored(stolenDir, hashSkillFolderEntries(stolenDir).hash)).toBe(false);

    // Create an authored skill folder, then try to move a project file into it.
    const ownDir = join(project, ".agents", "skills", "own");
    const c = runWriteWithRecord(state, project, "write_file", {
      path: ".agents/skills/own/SKILL.md",
      content: skillMd("own", "mine"),
    });
    expect(recordAuthoredAfterWrite(c.snap, await c.out, { runId: "r1", now: NOW })).toEqual([ownDir]);

    const m2 = runWriteWithRecord(state, project, "move_path", {
      from: "loose.sh",
      to: ".agents/skills/own/loose.sh",
    });
    expect(recordAuthoredAfterWrite(m2.snap, await m2.out, { runId: "r1", now: NOW })).toEqual([]);
    expect(new SkillAuthoredStore(state).isAuthored(ownDir, hashSkillFolderEntries(ownDir).hash)).toBe(false);

    // Rename inside an authored skill folder records the new hash.
    const own2Dir = join(project, ".agents", "skills", "own2");
    const c1 = runWriteWithRecord(state, project, "write_file", { path: ".agents/skills/own2/SKILL.md", content: skillMd("own2", "mine") });
    recordAuthoredAfterWrite(c1.snap, await c1.out, { runId: "r1", now: NOW });
    const c2 = runWriteWithRecord(state, project, "write_file", { path: ".agents/skills/own2/a.sh", content: "echo a\n" });
    recordAuthoredAfterWrite(c2.snap, await c2.out, { runId: "r1", now: NOW });

    const m3 = runWriteWithRecord(state, project, "move_path", {
      from: ".agents/skills/own2/a.sh",
      to: ".agents/skills/own2/b.sh",
    });
    expect(recordAuthoredAfterWrite(m3.snap, await m3.out, { runId: "r1", now: NOW })).toEqual([own2Dir]);
    expect(new SkillAuthoredStore(state).isAuthored(own2Dir, hashSkillFolderEntries(own2Dir).hash)).toBe(true);

    // Moving a file out of an authored skill folder records the remaining folder.
    const m4 = runWriteWithRecord(state, project, "move_path", {
      from: ".agents/skills/own2/b.sh",
      to: "moved-out.sh",
    });
    expect(recordAuthoredAfterWrite(m4.snap, await m4.out, { runId: "r1", now: NOW })).toEqual([own2Dir]);
    expect(new SkillAuthoredStore(state).isAuthored(own2Dir, hashSkillFolderEntries(own2Dir).hash)).toBe(true);
  });

  test("run_cmd writes are never recorded, and skill writes remain self_config in build and smart", () => {
    const { project, state } = makeEnv();
    const snap = captureAuthoredSnapshot({
      toolName: "run_cmd",
      args: { command: "echo hi > .agents/skills/cmd-s/run.sh" },
      projectRoot: project,
      stateDir: state,
    });
    expect(snap).toBeNull();

    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = createRegistry([writeFileTool, editFileTool, movePathTool, deletePathTool, runCmdTool]);
      for (const tier of ["build", "smart"] as const) {
        const opts = {
          mode: "build" as const,
          ...(tier === "smart" ? { smart: true } : {}),
          projectRoot: project,
          stateDir: state,
          db,
          runId: "r",
          registry,
        };
        const v = check("write_file", { path: ".agents/skills/new-s/run.sh", content: "echo hi\n" }, opts);
        expect([tier, v.verdict, v.effectiveEffectClass]).toEqual([tier, "ask", "self_config"]);
      }
    } finally {
      db.close();
    }
  });

  test("dispatch records authored skill when human-approved, and does not when paused/denied", async () => {
    const { project, state } = makeEnv();
    const db = openLog(":memory:");
    const reg = createRegistry([writeFileTool]);
    const dir = join(project, ".agents", "skills", "agent-made");

    // Without approval, write_file into skill folder pauses at self_config ask and records nothing.
    const paused = await runGraph(
      db,
      "r-paused",
      buildReActGraph({
        id: "r-paused",
        planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "self_config", allowOutsideRoot: false },
      }),
      {
        mode: "build",
        projectRoot: project,
        stateDir: state,
        provider: createStubProvider([
          stubTurn({ calls: [{ name: "write_file", args: { path: ".agents/skills/agent-made/run.sh", content: "echo hi\n" } }] }),
          stubTurn({ text: "done", control: { stopReason: "completed" } }),
        ]),
        registry: reg,
      },
    );
    expect(paused.status).toBe("paused");
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(skillAuthoredPath(state))).toBe(false);

    // Resuming with denial leaves nothing written and nothing recorded.
    const denied = await resumeGraph(db, "r-paused", {
      mode: "build",
      projectRoot: project,
      stateDir: state,
      denyAsk: true,
      provider: createStubProvider([stubTurn({ text: "ok", control: { stopReason: "completed" } })]),
      registry: reg,
    });
    expect(denied.status).toBe("succeeded");
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(skillAuthoredPath(state))).toBe(false);

    // Resuming a paused self_config ask with human approval records the authored hash.
    const db2 = openLog(":memory:");
    const paused2 = await runGraph(
      db2,
      "r-ok",
      buildReActGraph({
        id: "r-ok",
        planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "self_config", allowOutsideRoot: false },
      }),
      {
        mode: "build",
        projectRoot: project,
        stateDir: state,
        provider: createStubProvider([
          stubTurn({ calls: [{ name: "write_file", args: { path: ".agents/skills/agent-made/run.sh", content: "echo hi\n" } }] }),
          stubTurn({ text: "done", control: { stopReason: "completed" } }),
        ]),
        registry: reg,
      },
    );
    expect(paused2.status).toBe("paused");
    const ok = await resumeGraph(db2, "r-ok", {
      mode: "build",
      projectRoot: project,
      stateDir: state,
      humanApprovalId: "h-1",
      provider: createStubProvider([stubTurn({ text: "done", control: { stopReason: "completed" } })]),
      registry: reg,
    });
    expect(ok.events.some((e) => e.kind === "tool.result" && JSON.parse(e.payload).ok === true)).toBe(true);
    expect(new SkillAuthoredStore(state).isAuthored(dir, hashSkillFolderEntries(dir).hash)).toBe(true);
  });

  test("undo or one-byte change after authoring invalidates the authored match", async () => {
    const { project, state } = makeEnv();
    const dir = join(project, ".agents", "skills", "undo-s");
    const c1 = runWriteWithRecord(state, project, "write_file", {
      path: ".agents/skills/undo-s/SKILL.md",
      content: skillMd("undo-s", "v1"),
    });
    recordAuthoredAfterWrite(c1.snap, await c1.out, { runId: "r1", now: NOW });
    const c2 = runWriteWithRecord(state, project, "write_file", {
      path: ".agents/skills/undo-s/run.sh",
      content: "echo v1\n",
    });
    recordAuthoredAfterWrite(c2.snap, await c2.out, { runId: "r1", now: NOW });

    const set = openSkillSet({ stateDir: state, projectRoot: project, attended: true, toolNames: new Set(["skill"]), env: {} });
    const sk = set.skill("undo-s")!;
    set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.refresh();
    expect(set.status("undo-s")?.state).toBe("on");

    // Simulate a restore to an earlier unauthored version (or external modification)
    writeFileSync(join(dir, "run.sh"), "echo restored-external\n", "utf8");
    set.refresh();
    expect(set.authoredStore.isAuthored(dir, set.skill("undo-s")!.hash)).toBe(false);
    expect(set.status("undo-s")?.state).toBe("needs-approval");
    set.close();
  });

  test("damaged skill-authored.json and throwing store never fail the write or stop the run", async () => {
    const { project, state } = makeEnv();
    const skillDir = join(project, ".agents", "skills", "damaged-s");
    writeSkillFiles(skillDir, { "SKILL.md": skillMd("damaged-s", "v1"), "run.sh": "echo v1\n" });
    writeFileSync(skillAuthoredPath(state), "{not valid json", "utf8");

    const warn1: string[] = [];
    const snap1 = captureAuthoredSnapshot({
      toolName: "write_file",
      args: { path: ".agents/skills/damaged-s/run.sh", content: "echo v2\n" },
      projectRoot: project,
      stateDir: state,
      onWarning: (m) => warn1.push(m),
    });
    expect(snap1).not.toBeNull();
    expect(warn1.length).toBe(1);

    const warn2: string[] = [];
    const throwingStore = {
      isAuthored: () => {
        throw new Error("store read boom");
      },
      record: () => {
        throw new Error("store write boom");
      },
    } as unknown as SkillAuthoredStore;
    const snap2 = captureAuthoredSnapshot({
      toolName: "write_file",
      args: { path: ".agents/skills/throw-s/run.sh", content: "echo hi\n" },
      projectRoot: project,
      stateDir: state,
      authoredStore: throwingStore,
      onWarning: (m) => warn2.push(m),
    });
    expect(snap2).not.toBeNull();
    const out2 = await writeFileTool.run(
      { path: ".agents/skills/throw-s/run.sh", content: "echo hi\n" },
      { projectRoot: project, stateDir: state, runId: "r-throw" },
    );
    expect(recordAuthoredAfterWrite(snap2, out2, { runId: "r-throw", now: NOW, authoredStore: throwingStore, onWarning: (m) => warn2.push(m) })).toEqual([]);
    expect(warn2.length).toBe(1);
    expect(warn2[0]).toContain("store write boom");

    // Full runGraph with damaged skill-authored.json: write succeeds, warning logged, nothing recorded, run goes on.
    const db = openLog(":memory:");
    const reg = createRegistry([writeFileTool]);
    const paused = await runGraph(
      db,
      "r-dmg",
      buildReActGraph({
        id: "r-dmg",
        planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "self_config", allowOutsideRoot: false },
      }),
      {
        mode: "build",
        projectRoot: project,
        stateDir: state,
        provider: createStubProvider([
          stubTurn({ calls: [{ name: "write_file", args: { path: ".agents/skills/dmg-run/run.sh", content: "echo ok\n" } }] }),
          stubTurn({ text: "done", control: { stopReason: "completed" } }),
        ]),
        registry: reg,
      },
    );
    expect(paused.status).toBe("paused");
    const resumed = await resumeGraph(db, "r-dmg", {
      mode: "build",
      projectRoot: project,
      stateDir: state,
      humanApprovalId: "h-dmg",
      provider: createStubProvider([stubTurn({ text: "done", control: { stopReason: "completed" } })]),
      registry: reg,
    });
    expect(resumed.events.some((e) => e.kind === "tool.result" && JSON.parse(e.payload).ok === true)).toBe(true);
    expect(resumed.events.some((e) => e.kind === "loop.warn")).toBe(true);
    expect(existsSync(join(project, ".agents", "skills", "dmg-run", "run.sh"))).toBe(true);
    expect(readFileSync(skillAuthoredPath(state), "utf8")).toBe("{not valid json");
  });
});
