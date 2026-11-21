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
    `Paths outside the project root: ${c.allowOutsideRoot ? "allowed" : "not allowed"}`,
    ...(c.maxLoopIterations !== undefined ? [`Loop iterations at most: ${c.maxLoopIterations}`] : []),
    `Tool calls per turn at most: ${c.maxToolsPerTurn}`,
    `Budget: ${budget.length > 0 ? budget.join(", ") : "none set"}`,
  ].join("\n");
}

export function renderOperatorContext(instructions: string): string {
  return ["## Operator instructions", escapeMarkers(instructions)].join("\n");
}
