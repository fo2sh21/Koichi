import { existsSync } from "node:fs";
import { join } from "node:path";
import { countsAsPerson } from "../../core/person.ts";
import { scrubStringWithFlag } from "../../core/scrub.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { openSkillSet } from "../../runtime/skills-home.ts";
import { safeSkillLine } from "../../skills/skill-report.ts";
import { isLiftableStatus, type SkillStatus } from "../../skills/skill-status.ts";
import type { SkillSet } from "../../skills/skill-set.ts";
import type { ConnectionContext } from "../connection.ts";
import { jsonRpcError } from "./errors.ts";
import type { SessionRecord } from "./store.ts";
import { ensureSessionSkills, sessionRegistry, type SessionDeps } from "./turns.ts";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function projectSkillFile(projectRoot: string, name: string): boolean {
  if (!SKILL_NAME.test(name)) return false;
  return [join(projectRoot, ".agents", "skills", name, "SKILL.md"), join(projectRoot, ".claude", "skills", name, "SKILL.md")].some((file) => {
    try {
      return existsSync(file);
    } catch {
      return false;
    }
  });
}

function refusalFor(status: SkillStatus, name: string): string | null {
  switch (status.state) {
    case "off":
      return `skill "${name}" is turned off; run koichi skills use ${name} automatic to turn it on`;
    case "needs-approval":
      return `skill "${name}" has scripts and needs approval; run koichi outside approve skill ${name}`;
    case "flagged":
      return `skill "${name}" was flagged by check; run koichi skills accept ${name} to accept it`;
    case "missing-tool":
      return `${status.reason ?? `skill "${name}" needs a tool that is not available`}; turn on that tool or edit its requires-tools list`;
    case "held": {
      const reason = status.reason ?? "";
      if (reason.includes("not run unattended")) {
        return `skill "${name}" needs a safety check, which is not run unattended; open an interactive session to check it`;
      }
      if (reason.includes("changed")) {
        return `skill "${name}" changed and is waiting for a safety check; send a message in an interactive session or run koichi skills list to see it`;
      }
      if (status.check?.outcome === "unchecked") {
        return `the check of skill "${name}" gave no usable answer; run koichi skills accept ${name} to accept it`;
      }
      return `skill "${name}" is waiting for a safety check; send a message first or run koichi skills list to see it`;
    }
    default:
      return null;
  }
}

export interface SkillCall {
  name: string;
  args: string;
  undoLift?: () => void;
}

export function resolveSkillCall(
  deps: SessionDeps,
  session: SessionRecord,
  name: string,
  args: string,
  ctx?: Pick<ConnectionContext, "client">,
): SkillCall {
  const { skills } = ensureSessionSkills(deps, session, sessionRegistry(deps, session), session.attended !== false);
  const skill = skills.skill(name);
  if (!skill) {
    const untrusted = skills.warnings().some((w) => w.message.includes("not trusted"));
    if (untrusted && projectSkillFile(session.projectRoot, name)) {
      if (!ctx?.client || !countsAsPerson(ctx.client)) {
        throw jsonRpcError(ERROR_CODES.forbidden_scope, "only a human client can run a skill with /name");
      }
      throw jsonRpcError(
        ERROR_CODES.invalid_state,
        `project skills are not trusted; run "koichi trust" in this folder to turn skill "${safeSkillLine(name)}" on`,
      );
    }
    throw jsonRpcError(ERROR_CODES.invalid_params, `unknown command: /${safeSkillLine(name)}`);
  }
  if (!ctx?.client || !countsAsPerson(ctx.client)) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, "only a human client can run a skill with /name");
  }
  let status = skills.status(name)!;
  const refusal = refusalFor(status, name);
  if (refusal !== null) throw jsonRpcError(ERROR_CODES.invalid_state, safeSkillLine(refusal));
  if (isLiftableStatus(status)) {
    const wasLifted = status.lifted;
    const lifted = skills.liftRefusal(name);
    if (!lifted.ok) throw jsonRpcError(ERROR_CODES.invalid_state, safeSkillLine(lifted.reason));
    if (!wasLifted) return { name: skill.name, args, undoLift: () => skills.undoLift(skill.name) };
    status = skills.status(name)!;
  }
  if (!status.usable && !status.lifted) {
    throw jsonRpcError(ERROR_CODES.invalid_state, safeSkillLine(status.reason ?? `skill "${name}" is not available`));
  }
  return { name: skill.name, args };
}

export interface SkillSlashCommand {
  name: string;
  description: string;
  args?: string;
  source: "skill";
}

function openedSlashSkillSet(deps: SessionDeps, projectRoot: string, session: SessionRecord | null): SkillSet {
  const baseRegistry = session ? sessionRegistry(deps, session) : deps.catalog.base;
  const set = openSkillSet({
    stateDir: deps.stateDir,
    projectRoot,
    attended: session ? session.attended !== false : true,
    toolNames: new Set(baseRegistry.tools.keys()),
  });
  const registry = deps.catalog.withSkill(baseRegistry, set.hasSkillTool());
  if (registry !== baseRegistry) set.setToolNames(new Set(registry.tools.keys()));
  return set;
}

export function skillSlashCommands(
  deps: SessionDeps,
  projectRoot: string,
  builtinNames: ReadonlySet<string>,
  session: SessionRecord | null = null,
): SkillSlashCommand[] {
  const set = openedSlashSkillSet(deps, projectRoot, session);
  try {
    const out: SkillSlashCommand[] = [];
    for (const skill of set.all()) {
      const status = set.status(skill.name);
      if (!status || !(status.usable || isLiftableStatus(status))) continue;
      const commandName = `/${skill.name}`;
      if (builtinNames.has(commandName)) continue;
      const description = safeSkillLine(scrubStringWithFlag(skill.description).out, 1000) || `Run skill ${skill.name}`;
      const args = skill.argumentHint !== undefined ? safeSkillLine(scrubStringWithFlag(skill.argumentHint).out, 200) : undefined;
      out.push({
        name: commandName,
        description,
        ...(args !== undefined ? { args } : {}),
        source: "skill",
      });
    }
    return out;
  } finally {
    set.close();
  }
}
