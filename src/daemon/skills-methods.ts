import { resolve } from "node:path";
import type { z } from "zod";
import { unscrubHomeDir } from "../core/checkpoint-multipath.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import {
  SkillsAcceptParams,
  SkillsListParams,
  SkillsPickParams,
  SkillsSetParams,
  type SkillsAcceptResult,
  type SkillsListResult,
  type SkillsPickResult,
  type SkillsSetResult,
} from "../protocol/skills.ts";
import { openSkillSet } from "../runtime/skills-home.ts";
import type { SkillSet } from "../skills/skill-set.ts";
import { buildSkillReport, projectSkillRunIds, safeSkillLine, skillOpenStats, type SkillOpenStat } from "../skills/skill-report.ts";
import { skillKeyOf, skillVersionOf } from "../skills/skill-status.ts";
import type { ToolCatalog } from "../tools/catalog.ts";
import { norm } from "../tools/paths.ts";
import type { AuthedClient, ConnectionContext } from "./connection.ts";
import { canonicalProjectDir, isInsideProjects } from "./project-access.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import type { SessionStore } from "./sessions/store.ts";

export interface SkillsMethodsOptions {
  stateDir: string;
  catalog?: ToolCatalog;
  db?: Database;
  sessions?: SessionStore;
  env?: Record<string, string | undefined>;
}

const FALLBACK_TOOLS = ["read_file", "write_file", "edit_file", "run_cmd", "list_dir", "search_corpus", "skill"];

function parsed<T extends z.ZodType>(schema: T, params: unknown, method: string): z.infer<T> {
  const result = schema.safeParse(params);
  if (!result.success) throw jsonRpcError(ERROR_CODES.invalid_params, `invalid params for ${method}`);
  return result.data;
}

function projectDir(path: string): string {
  const root = canonicalProjectDir(path);
  if (root === null) throw jsonRpcError(ERROR_CODES.invalid_params, `not a folder: ${path}`);
  return root;
}

function toolNamesOf(opts: SkillsMethodsOptions): ReadonlySet<string> {
  return opts.catalog?.knownTools ?? new Set(FALLBACK_TOOLS);
}

function openSet(opts: SkillsMethodsOptions, projectRoot: string, attended: boolean): SkillSet {
  return openSkillSet({
    stateDir: opts.stateDir,
    projectRoot,
    attended,
    toolNames: toolNamesOf(opts),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  });
}

function requireAdminPerson(ctx: ConnectionContext): AuthedClient {
  const client = ctx.client;
  if (!client) throw jsonRpcError(ERROR_CODES.forbidden_scope, "only a signed-in person's client can change skills");
  if (client.kind !== "human" || !client.scopes.includes("admin")) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, "only a person's client with admin access can change skills");
  }
  if ((client.projects?.length ?? 0) > 0) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, "a skill change counts in every folder, and this client is kept to some of them");
  }
  return client;
}

function approverOf(client: AuthedClient) {
  return { clientId: client.clientId, name: client.name, kind: client.kind, scopes: [...client.scopes] };
}

function listResult(opts: SkillsMethodsOptions, p: z.infer<typeof SkillsListParams>, ctx: ConnectionContext): SkillsListResult {
  const projectRoot = projectDir(p.projectRoot);
  const projects = ctx.client?.projects ?? [];
  if (projects.length > 0 && !isInsideProjects(projectRoot, projects)) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, "this client is kept to some folders, and this one is not among them");
  }
  let opens: Map<string, SkillOpenStat> = new Map();
  let ownSet: SkillSet | null = null;
  let set: SkillSet;
  if (p.sessionId !== undefined) {
    const rec = opts.sessions?.get(p.sessionId) ?? null;
    if (!rec) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${p.sessionId}`);
    if (norm(resolve(unscrubHomeDir(rec.projectRoot))) !== norm(resolve(projectRoot))) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `session ${p.sessionId} is in another folder`);
    }
    if (rec.skills) {
      rec.skills.refresh();
      set = rec.skills;
    } else {
      ownSet = openSet(opts, projectRoot, rec.attended !== false);
      set = ownSet;
    }
    if (opts.db && opts.sessions) opens = skillOpenStats(opts.db, opts.sessions.runIds(p.sessionId));
  } else {
    ownSet = openSet(opts, projectRoot, true);
    set = ownSet;
    if (opts.db) opens = skillOpenStats(opts.db, projectSkillRunIds(opts.db, projectRoot));
  }
  try {
    return buildSkillReport(set, opens);
  } finally {
    ownSet?.close();
  }
}

function setResult(opts: SkillsMethodsOptions, p: z.infer<typeof SkillsSetParams>, ctx: ConnectionContext): SkillsSetResult {
  const client = requireAdminPerson(ctx);
  const projectRoot = projectDir(p.projectRoot);
  const set = openSet(opts, projectRoot, true);
  try {
    const skill = set.skill(p.name);
    if (!skill) throw jsonRpcError(ERROR_CODES.not_found, `no skill named ${p.name} is set up here`);
    if (skill.layer !== p.layer) {
      throw jsonRpcError(ERROR_CODES.invalid_state, `skill ${p.name} is a ${skill.layer} skill, not a ${p.layer} skill`);
    }
    const saved = set.settingsStore.set(
      skillKeyOf(skill),
      {
        ...(p.use !== undefined ? { use: p.use } : {}),
        ...(p.pinned !== undefined ? { pinned: p.pinned } : {}),
      },
      approverOf(client),
    );
    const effective = saved.use === "off" ? "off" : skill.manualOnly || saved.use === "manual" ? "manual" : "automatic";
    return { name: skill.name, layer: skill.layer, hash: skill.hash, setting: effective, pinned: saved.pinned === true };
  } finally {
    set.close();
  }
}

function acceptResult(opts: SkillsMethodsOptions, p: z.infer<typeof SkillsAcceptParams>, ctx: ConnectionContext): SkillsAcceptResult {
  const client = requireAdminPerson(ctx);
  const projectRoot = projectDir(p.projectRoot);
  const set = openSet(opts, projectRoot, true);
  try {
    const skill = set.skill(p.name);
    if (!skill) throw jsonRpcError(ERROR_CODES.not_found, `no skill named ${p.name} is set up here`);
    if (skill.hash !== p.hash) throw jsonRpcError(ERROR_CODES.invalid_state, `skill ${p.name} changed since it was shown; look at it again`);
    const check = set.checkStore.check(skill.hash);
    if (!check) {
      throw jsonRpcError(ERROR_CODES.invalid_state, `skill ${p.name} has not been checked yet, so there is nothing to accept`);
    }
    if (check.outcome === "clean") {
      throw jsonRpcError(ERROR_CODES.invalid_state, `skill ${p.name} passed its check and does not need accepting`);
    }
    set.settingsStore.set(skillKeyOf(skill), { acceptedHash: skill.hash }, approverOf(client));
    return { name: skill.name, hash: skill.hash, accepted: true };
  } finally {
    set.close();
  }
}

function pickResult(opts: SkillsMethodsOptions, p: z.infer<typeof SkillsPickParams>, ctx: ConnectionContext): SkillsPickResult {
  const client = requireAdminPerson(ctx);
  const projectRoot = projectDir(p.projectRoot);
  const set = openSet(opts, projectRoot, true);
  try {
    const winner = set.skill(p.winner.name);
    if (!winner) throw jsonRpcError(ERROR_CODES.not_found, `no skill named ${p.winner.name} is set up here`);
    const loser = set.skill(p.loser.name);
    if (!loser) throw jsonRpcError(ERROR_CODES.not_found, `no skill named ${p.loser.name} is set up here`);
    for (const [skill, ref] of [[winner, p.winner], [loser, p.loser]] as const) {
      if (ref.layer !== undefined && ref.layer !== skill.layer) {
        throw jsonRpcError(ERROR_CODES.invalid_state, `skill ${skill.name} is a ${skill.layer} skill, not a ${ref.layer} skill`);
      }
      if (skill.hash !== ref.hash) {
        throw jsonRpcError(ERROR_CODES.invalid_state, `skill ${skill.name} changed since it was shown; look at it again`);
      }
    }
    if (winner.name === loser.name) throw jsonRpcError(ERROR_CODES.invalid_params, "a skill cannot be picked over itself");
    const verdict = set.checkStore.pair(winner.hash, loser.hash);
    if (!verdict?.sameJob) {
      throw jsonRpcError(ERROR_CODES.invalid_state, `skills ${winner.name} and ${loser.name} are not marked as doing the same job`);
    }
    set.settingsStore.choose(skillVersionOf(winner), skillVersionOf(loser), skillVersionOf(winner), approverOf(client));
    return { winner: winner.name, loser: loser.name, winnerHash: winner.hash, loserHash: loser.hash };
  } finally {
    set.close();
  }
}

function answer(method: string, params: unknown, ctx: ConnectionContext, opts: SkillsMethodsOptions): unknown {
  if (method === "skills.list") return listResult(opts, parsed(SkillsListParams, params, method), ctx);
  if (method === "skills.set") return setResult(opts, parsed(SkillsSetParams, params, method), ctx);
  if (method === "skills.accept") return acceptResult(opts, parsed(SkillsAcceptParams, params, method), ctx);
  if (method === "skills.pick") return pickResult(opts, parsed(SkillsPickParams, params, method), ctx);
  throw jsonRpcError(ERROR_CODES.method_not_found, `method not implemented: ${method}`);
}

export function handleSkillsMethod(method: string, params: unknown, ctx: ConnectionContext, opts: SkillsMethodsOptions): unknown {
  try {
    return answer(method, params, ctx, opts);
  } catch (e) {
    if (e instanceof Error) {
      e.message = safeSkillLine(e.message);
      if ("code" in e && typeof e.code === "number") throw e;
      throw jsonRpcError(ERROR_CODES.invalid_state, e.message);
    }
    throw e;
  }
}
