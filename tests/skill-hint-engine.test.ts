import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { SkillSet } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import type { SkillsConfig } from "../src/config/operator.ts";
import type { PromptPart } from "../src/graph/engine/types.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-hint-engine-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(
  base: string,
  name: string,
  description: string,
  body: string,
  extraFrontmatter = "",
): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n${extraFrontmatter}---\n${body}\n`,
    "utf8",
  );
}

function makeSet(state: string, project: string): SkillSet {
  const set = new SkillSet({
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["read_file", "skill"]),
    isApproved: makeSkillApprovalCheck(state, project),
  });
  for (const sk of set.all()) {
    set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  }
  set.refresh();
  return set;
}

function recordingProvider(inner: Provider, seen: CompiledRequest[]): Provider {
  return {
    id: inner.id,
    capabilities: inner.capabilities,
    async *send(req: CompiledRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
      seen.push(req);
      yield* inner.send(req, signal);
    },
  };
}

function bodyText(req: CompiledRequest | undefined): string {
  return req === undefined ? "" : JSON.stringify(req.body);
}

const PROMPT = "Resize these product images for the storefront";
const HINT = "A skill may fit this task: image-resizer. Open it with the skill tool if it does.";

interface HintRunOpts {
  skillChecks?: SkillsConfig;
  skillCall?: { name: string; args?: string };
  promptParts?: PromptPart[];
  prompt?: string;
  extraSkill?: boolean;
}

async function runHint(runId: string, opts: HintRunOpts = {}) {
  const base = tempDir();
  const state = join(base, "state");
  const project = join(base, "project");
  mkdirSync(project, { recursive: true });
  writeSkill(project, "image-resizer", "Resize product images for web storefronts", "image resize body");
  if (opts.extraSkill === true) {
    writeSkill(
      project,
      "image-resizer-manual",
      "Resize product images for web storefronts manually",
      "image resize body",
      "disable-model-invocation: true\n",
    );
  }
  const skills = makeSet(state, project);
  const db = openLog(":memory:");
  try {
    const seen: CompiledRequest[] = [];
    const provider = recordingProvider(
      createStubProvider([
        stubTurn({ calls: [{ name: "read_file", args: { path: "AGENTS.md" } }] }),
        stubTurn({ text: "done", control: { stopReason: "completed" } }),
      ]),
      seen,
    );
    writeFileSync(join(project, "AGENTS.md"), "Project rule: be concise.\n", "utf8");
    const res = await runGraph(
      db,
      runId,
      buildReActGraph({
        id: runId,
        prompt: opts.prompt ?? PROMPT,
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        provider,
        registry: defaultCatalog().withSkill(defaultRegistry(), true),
        skills,
        ...(opts.skillChecks ? { skillChecks: opts.skillChecks } : {}),
        ...(opts.skillCall ? { skillCall: opts.skillCall } : {}),
        ...(opts.promptParts ? { promptParts: opts.promptParts } : {}),
      },
    );
    expect(res.status).toBe("succeeded");
    const events = readRun(db, runId);
    const hinted = events.filter((e) => e.kind === "skill.hinted").map((e) => JSON.parse(e.payload) as { names: string[] });
    const transcriptJson = projectedTranscript(db, runId)
      .map((row) => JSON.stringify(loadTranscriptItem(db, row.blob_ref)))
      .join("\n");
    return { seen, hinted, transcriptJson };
  } finally {
    db.close();
    skills.close();
  }
}

describe("skill hint in provider requests", () => {
  test("off by default and when hint is false: no line, no event", async () => {
    for (const [runId, skillChecks] of [
      ["r-off-default", undefined],
      ["r-off-false", { hint: false }],
    ] as const) {
      const out = await runHint(runId, skillChecks ? { skillChecks } : {});
      expect(out.seen.length).toBeGreaterThanOrEqual(2);
      expect(bodyText(out.seen[0])).not.toContain("A skill may fit this task");
      expect(out.hinted).toEqual([]);
    }
  });

  test("on: appends the exact line and event once on first request, never on a later turn or in transcript", async () => {
    const out = await runHint("r-on", { skillChecks: { hint: true } });
    expect(out.seen.length).toBe(2);
    expect(bodyText(out.seen[0])).toContain(HINT);
    expect(bodyText(out.seen[1])).not.toContain("A skill may fit this task");
    expect(out.hinted).toEqual([{ names: ["image-resizer"] }]);
    expect(out.transcriptJson).not.toContain("A skill may fit this task");
  });

  test("a skill already opened for the run is not hinted", async () => {
    const out = await runHint("r-open", {
      skillChecks: { hint: true },
      skillCall: { name: "image-resizer" },
    });
    expect(bodyText(out.seen[0])).not.toContain("A skill may fit this task");
    expect(out.hinted).toEqual([]);
  });

  test("agent-origin prompt text does not trigger a hint", async () => {
    const out = await runHint("r-agent", {
      skillChecks: { hint: true },
      promptParts: [{ text: PROMPT, origin: "agent" }],
    });
    expect(bodyText(out.seen[0])).not.toContain("A skill may fit this task");
    expect(out.hinted).toEqual([]);
  });

  test("only the human prompt text is matched when agent and human parts are joined", async () => {
    const agentText = "Resize these product images for the storefront";
    const humanText = "Say hello to the team";
    const mixed = await runHint("r-mixed-no", {
      skillChecks: { hint: true },
      prompt: `${agentText}\n\n${humanText}`,
      promptParts: [
        { text: agentText, origin: "agent" },
        { text: humanText, origin: "human" },
      ],
    });
    expect(bodyText(mixed.seen[0])).not.toContain("A skill may fit this task");
    expect(mixed.hinted).toEqual([]);

    const humanMatch = "Resize these product images for the storefront";
    const agentNonMatch = "Say hello to the team";
    const humanOnly = await runHint("r-mixed-yes", {
      skillChecks: { hint: true },
      prompt: `${humanMatch}\n\n${agentNonMatch}`,
      promptParts: [
        { text: humanMatch, origin: "human" },
        { text: agentNonMatch, origin: "agent" },
      ],
    });
    expect(bodyText(humanOnly.seen[0])).toContain(HINT);
    expect(humanOnly.hinted).toEqual([{ names: ["image-resizer"] }]);
  });

  test("non-listable manual-only skills are never hinted", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeSkill(
      project,
      "image-resizer",
      "Resize product images for web storefronts",
      "image resize body",
      "disable-model-invocation: true\n",
    );
    const skills = makeSet(state, project);
    const db = openLog(":memory:");
    try {
      const seen: CompiledRequest[] = [];
      const provider = recordingProvider(createStubProvider([stubTurn({ text: "done" })]), seen);
      await runGraph(
        db,
        "r-manual",
        buildReActGraph({
          id: "r-manual",
          prompt: PROMPT,
          planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
        }),
        {
          mode: "plan",
          projectRoot: project,
          stateDir: state,
          provider,
          registry: defaultCatalog().withSkill(defaultRegistry(), true),
          skills,
          skillChecks: { hint: true },
        },
      );
      expect(bodyText(seen[0])).not.toContain("A skill may fit this task");
      expect(readRun(db, "r-manual").filter((e) => e.kind === "skill.hinted")).toEqual([]);
    } finally {
      db.close();
      skills.close();
    }
  });
});
