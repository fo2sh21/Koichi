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
  fewerStops?: true;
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
    ...(c.fewerStops
      ? ["Questions: use ask_user only when a wrong guess would waste the whole run or could not be undone. Otherwise pick the sensible option, say which, carry on, and list the choice under \"Unverified:\" in your final answer."]
      : []),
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

export function codeModeGuidance(tools: readonly string[]): string {
  return [
    "## Code mode",
    "run_script runs the body of a JavaScript async function in a sandbox. Its only capability is `await tools.<name>(args)`, with the same arguments the tool takes directly. Print with `text(...)` or `return` a value: only that comes back to you, not the tool results themselves.",
    "Use it only when you can confidently plan several independent calls up front, for example reading or searching many known files at once. When you need one result before choosing the next call, or you are not sure, call the tools one at a time instead.",
    `Script tools: ${tools.join(", ")}. \`await tools.help("name")\` returns a tool's arguments. A call that would need approval or would change anything fails inside the script.`,
    "Limits: 30 s and 200 tool calls; long output is cut, so print only what you need.",
  ].join("\n");
}
