import type { EffectClass } from "../tools/contracts.ts";
import { escapeMarkers } from "./markers.ts";

export interface TaskContract {
  tier: "direct" | "plan" | "auto";
  allowedTools: readonly string[];
  maxEffectClass: EffectClass;
  allowOutsideRoot: boolean;
  maxLoopIterations?: number;
  maxToolsPerTurn: number;
  maxSteps?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  activeToolsets?: readonly string[];
}

export function renderTaskContract(c: TaskContract): string {
  const budget = [
    c.maxSteps !== undefined ? `${c.maxSteps} tool steps` : null,
    c.maxTokens !== undefined ? `${c.maxTokens} tokens` : null,
    c.maxCostUsd !== undefined ? `$${c.maxCostUsd.toFixed(2)}` : null,
  ].filter((s): s is string => s !== null);
  return [
    "## Task contract",
    `Tier: ${c.tier}`,
    `Allowed tools: ${c.allowedTools.length > 0 ? [...c.allowedTools].sort().join(", ") : "none"}`,
    ...(c.activeToolsets && c.activeToolsets.length > 0
      ? [`Active toolsets: ${[...c.activeToolsets].sort().join(", ")}`]
      : []),
    `Highest effect class: ${c.maxEffectClass}`,
    `Paths outside the project root: ${c.allowOutsideRoot ? "allowed" : "reads: call the tool directly, the harness asks the user (no ask_user first); writes: refused"}`,
    ...(c.maxLoopIterations !== undefined ? [`Loop iterations at most: ${c.maxLoopIterations}`] : []),
    `Tool calls per turn at most: ${c.maxToolsPerTurn}`,
    `Budget: ${budget.length > 0 ? budget.join(", ") : "none set"}`,
  ].join("\n");
}

export type NodeProfile = "coding" | "file-research" | "desktop" | "tester";

const PROFILE_OPERATOR_LINE: Readonly<Partial<Record<NodeProfile, string>>> = {
  tester: "To test, run `agent-browser skills get dogfood` with run_cmd and follow it.",
  desktop: "For desktop tasks, run `agent-desktop skills get desktop` with run_cmd and follow it.",
};

export function profileOperatorInstruction(profile?: NodeProfile): string | undefined {
  return profile ? PROFILE_OPERATOR_LINE[profile] : undefined;
}

export function renderOperatorContext(instructions: string, profile?: NodeProfile): string {
  const extra = profileOperatorInstruction(profile);
  const body = extra ? (instructions ? `${instructions}\n${extra}` : extra) : instructions;
  return ["## Operator instructions", escapeMarkers(body)].join("\n");
}

export const CODE_GRAPH_GUIDANCE = "## Code navigation\nLocate code with find_symbol or outline, then read it with read_symbol; read whole files only when you need all of them.";
