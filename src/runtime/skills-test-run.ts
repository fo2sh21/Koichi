import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../core/app-name.ts";
import { openDatabase } from "../core/sqlite.ts";
import { assembleResponse } from "../providers/assemble.ts";
import type { Provider } from "../providers/types.ts";
import {
  buildJudgeUser,
  JUDGE_SYSTEM,
  parseJudgeAnswer,
  type JudgeAnswer,
  type JudgeInput,
} from "../skills/test-judge.ts";
import { defaultCatalog } from "../tools/catalog.ts";
import { resolveCliLiveOptions } from "./cli-live.ts";
import { EXIT_CODES, runExec } from "./exec/exec.ts";
import { SKILLS_HOME_ENV } from "./skills-home.ts";

export interface AgentRunRequest {
  prompt: string;
  projectDir: string;
  stateDir: string;
  skillsHome: string;
  withSkill: boolean;
}

export interface AgentRunResult {
  ok: boolean;
  answer: string;
  tokens: number;
  costUsd: number;
  error?: string;
}

export type JudgeFn = (input: JudgeInput) => Promise<JudgeAnswer>;

const JUDGE_TIMEOUT_MS = 60_000;
const JUDGE_MAX_TOKENS = 400;

export function userConfigPathFor(stateDir: string): string {
  return process.env[USER_CONFIG_ENV] || join(dirname(resolve(stateDir)), "config.json");
}

function readBudgetStats(stateDir: string): { tokens: number; costUsd: number } {
  const dbPath = join(stateDir, "harness.db");
  if (!existsSync(dbPath)) return { tokens: 0, costUsd: 0 };
  let db: ReturnType<typeof openDatabase> | null = null;
  try {
    db = openDatabase(dbPath, { readonly: true });
    const row = db
      .query("SELECT COALESCE(SUM(tokens_used), 0) AS tokens, COALESCE(SUM(cost_used), 0) AS costUsd FROM budgets")
      .get() as { tokens?: unknown; costUsd?: unknown } | null;
    const tokens = typeof row?.tokens === "number" && Number.isFinite(row.tokens) ? row.tokens : 0;
    const costUsd = typeof row?.costUsd === "number" && Number.isFinite(row.costUsd) ? row.costUsd : 0;
    return { tokens, costUsd };
  } catch {
    return { tokens: 0, costUsd: 0 };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function makeAgentRunner(userConfigPath: string): (req: AgentRunRequest) => Promise<AgentRunResult> {
  return async (req) => {
    const prevHome = process.env[SKILLS_HOME_ENV];
    const prevConfig = process.env[USER_CONFIG_ENV];
    process.env[SKILLS_HOME_ENV] = req.skillsHome;
    process.env[USER_CONFIG_ENV] = userConfigPath;
    try {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runExec(
        ["--no-daemon", "--project-root", req.projectDir, "--state-dir", req.stateDir, "--approve", "deny", "--", req.prompt],
        { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      );
      const stats = readBudgetStats(req.stateDir);
      const answer = out.join("").replace(/\r?\n$/, "");
      if (code !== EXIT_CODES.SUCCESS) {
        const tail = err.join("").trim().split(/\r?\n/).slice(-3).join(" ");
        return {
          ok: false,
          answer,
          ...stats,
          error: `exec exited with code ${code}${tail ? `: ${tail}` : ""}`,
        };
      }
      return { ok: true, answer, ...stats };
    } finally {
      if (prevHome === undefined) delete process.env[SKILLS_HOME_ENV];
      else process.env[SKILLS_HOME_ENV] = prevHome;
      if (prevConfig === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = prevConfig;
    }
  };
}

async function askJudge(provider: Provider, model: string, input: JudgeInput): Promise<JudgeAnswer> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), JUDGE_TIMEOUT_MS);
  try {
    const body = {
      model,
      messages: [
        { role: "system", content: JUDGE_SYSTEM },
        { role: "user", content: buildJudgeUser(input) },
      ],
      temperature: 0,
      max_tokens: JUDGE_MAX_TOKENS,
    };
    const resp = await assembleResponse(provider.send({ body, toolNames: [] }, ctrl.signal), {
      toolNames: [],
      idPrefix: "skills-test",
    });
    if (resp.error) return { verdict: "cannot tell", quote: "" };
    return parseJudgeAnswer(resp.text);
  } catch {
    return { verdict: "cannot tell", quote: "" };
  } finally {
    clearTimeout(timer);
  }
}

export function makeDefaultJudge(stateDir: string, projectRoot: string): JudgeFn {
  const live = resolveCliLiveOptions(defaultCatalog(), [], stateDir, projectRoot);
  if (!live.ok) throw new Error(live.output);
  const model = live.modelOpts.model ?? live.modelOpts.profile?.defaultModel;
  const provider = live.modelOpts.provider;
  if (!provider || !model) {
    throw new Error("no model provider is configured; set provider in the user config");
  }
  return (input) => askJudge(provider, model, input);
}
