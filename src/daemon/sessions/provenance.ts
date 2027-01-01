import type { ConnectionContext } from "../connection.ts";
import { actingProgram, countsAsPerson } from "../../core/person.ts";
import type { PromptOrigin } from "../../graph/engine/types.ts";
import { MCP_CALL_TOOL, MCP_NAME_SEPARATOR, MCP_SEARCH_TOOL } from "../../mcp/types.ts";
import { classifyContext, runClassify } from "../../gateway/classify.ts";
import { ALWAYS_ASK_EFFECT_CLASSES, EFFECT_CLASS_RANK, type EffectClass, type ToolDef } from "../../tools/contracts.ts";
import { getTool, type ToolRegistry } from "../../tools/registry.ts";
import type { PendingAsk } from "./store.ts";

export function promptOrigin(ctx?: Pick<ConnectionContext, "client">): PromptOrigin {
  return ctx?.client && !countsAsPerson(ctx.client) ? "agent" : "human";
}

export interface AnswerProvenance {
  clientId: string | null;
  kind: "human" | "agent" | null;
  channel: "pipe" | "stdio";
  human: boolean;
  program?: string;
  via?: string;
  autoApprovedBy?: "exec-policy";
}

export function buildProvenance(
  ctx: ConnectionContext,
  opts: { via?: string; autoApprovedBy?: "exec-policy" },
): AnswerProvenance {
  const kind = ctx.client?.kind ?? null;
  const person = ctx.client === null || countsAsPerson(ctx.client);
  const autoApprovedBy = person ? opts.autoApprovedBy : undefined;
  const human = person && autoApprovedBy === undefined;
  const program = actingProgram(ctx.client);
  return {
    clientId: ctx.client?.clientId ?? null,
    kind,
    channel: ctx.channel,
    human,
    ...(program !== undefined ? { program } : {}),
    ...(opts.via !== undefined ? { via: opts.via } : {}),
    ...(autoApprovedBy !== undefined ? { autoApprovedBy } : {}),
  };
}

export function answererId(ctx: ConnectionContext, askId: string): string {
  if (ctx.client) return `client:${ctx.client.clientId}:${askId}`;
  return `daemon:${ctx.connectionId}:${askId}`;
}

export function isEffectClass(value: unknown): value is EffectClass {
  return typeof value === "string" && Object.hasOwn(EFFECT_CLASS_RANK, value);
}

/** inProjectRoot covers only a command's working folder; outsideWrite covers the paths it writes to. */
export function reachesOutsideRoot(payload: Record<string, unknown>): boolean {
  return payload["inProjectRoot"] === false || payload["outsideWrite"] === true;
}

const HUMAN_ONLY_ASK_SCOPES: ReadonlySet<string> = new Set(["always_ask_class", "outside_root", "policy_file"]);

const READ_PATH_TOOLS: ReadonlySet<string> = new Set(["read_file", "list_dir", "search_corpus"]);

const WRITE_PATH_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "move_path", "delete_path", "run_cmd"]);

function isMcpOrMissingMcpTool(tool: string, registry?: ToolRegistry): boolean {
  if (tool === MCP_CALL_TOOL || tool === MCP_SEARCH_TOOL) return true;
  const def = registry ? getTool(registry, tool) : undefined;
  if (def !== undefined) return def.mcp !== undefined;
  return tool.includes(MCP_NAME_SEPARATOR);
}

export interface HumanOnlyAskHint {
  args?: unknown;
  projectRoot?: string;
  stateDir?: string;
  effectClass?: string;
}

function readOnlyNetworkCall(def: ToolDef | undefined, hint?: HumanOnlyAskHint): boolean {
  if (!def?.classify || !hint || hint.args === undefined || hint.projectRoot === undefined) return false;
  const out = runClassify(def, hint.args, classifyContext(hint.projectRoot, { ...(hint.stateDir ? { stateDir: hint.stateDir } : {}) }));
  return "classification" in out && out.classification.effectClass === "network_call" && out.classification.readOnly;
}

function normalAlwaysAsks(def: ToolDef, hint?: HumanOnlyAskHint): boolean {
  let effectClass: string | undefined = hint?.effectClass;
  let readOnly = false;
  if (effectClass === undefined) {
    if (!def.classify) {
      effectClass = def.effectClass;
    } else if (hint && hint.args !== undefined && hint.projectRoot !== undefined) {
      const out = runClassify(def, hint.args, classifyContext(hint.projectRoot, { ...(hint.stateDir ? { stateDir: hint.stateDir } : {}) }));
      if (!("classification" in out)) return false;
      effectClass = out.classification.effectClass;
      readOnly = out.classification.readOnly;
    } else {
      return def.classifyRange
        ? def.classifyRange.some((cls) => ALWAYS_ASK_EFFECT_CLASSES.has(cls))
        : def.effectClass !== undefined && ALWAYS_ASK_EFFECT_CLASSES.has(def.effectClass);
    }
  }
  if (!isEffectClass(effectClass) || !ALWAYS_ASK_EFFECT_CLASSES.has(effectClass)) return false;
  return !(effectClass === "network_call" && readOnly);
}

function effectiveClassNeedsHuman(effectClass: EffectClass, def: ToolDef | undefined, hint?: HumanOnlyAskHint): boolean {
  if (!ALWAYS_ASK_EFFECT_CLASSES.has(effectClass)) return false;
  if (effectClass === "network_call" && readOnlyNetworkCall(def, hint)) return false;
  return true;
}

export function isHumanOnlyAsk(pend: PendingAsk, registry?: ToolRegistry, hint?: HumanOnlyAskHint): boolean {
  if (pend.kind === "ask_node") return true;
  if (pend.kind === "amendment") {
    if (pend.outsideItem !== undefined || pend.mcpDefHash !== undefined) return true;
    if (pend.tool !== undefined) {
      if (READ_PATH_TOOLS.has(pend.tool)) return true;
      if (pend.outsideRoot === true && WRITE_PATH_TOOLS.has(pend.tool)) return true;
      if (isMcpOrMissingMcpTool(pend.tool, registry)) return true;
      const def = registry ? getTool(registry, pend.tool) : undefined;
      const logged = isEffectClass(pend.effectiveEffectClass) ? pend.effectiveEffectClass : undefined;
      const hinted = logged === undefined && isEffectClass(hint?.effectClass) ? hint.effectClass : undefined;
      const effectiveClass = logged ?? hinted;
      if (effectiveClass !== undefined) return effectiveClassNeedsHuman(effectiveClass, def, hint);
      if (WRITE_PATH_TOOLS.has(pend.tool) && (pend.effectClassMissing === true || (def !== undefined && !def.classify && hint?.args !== undefined))) return true;
      if (def !== undefined && def.mcp === undefined && normalAlwaysAsks(def, hint)) return true;
    }
    return false;
  }
  if (pend.kind !== "tool") return false;
  return pend.askScope !== undefined && HUMAN_ONLY_ASK_SCOPES.has(pend.askScope);
}

export function mayAnswerRunCmdAmendment(
  ask: { kind: string; tool?: string; effectClass?: string; outsideRoot?: boolean },
  provenance: Pick<AnswerProvenance, "kind" | "autoApprovedBy" | "program">,
): boolean {
  if (ask.kind !== "amendment" || ask.tool !== "run_cmd" || ask.outsideRoot === true) return false;
  const agentAnswer = provenance.kind === "agent" && provenance.program === undefined && provenance.autoApprovedBy === undefined;
  const execPolicy = provenance.kind !== "agent" && provenance.autoApprovedBy === "exec-policy";
  if (!agentAnswer && !execPolicy) return false;
  const effectClass = ask.effectClass;
  if (!isEffectClass(effectClass)) return false;
  // An agent client or exec-policy may answer an opaque in-project command; protected-path and repeated-surprise classes stay human.
  return !ALWAYS_ASK_EFFECT_CLASSES.has(effectClass) || effectClass === "opaque";
}
