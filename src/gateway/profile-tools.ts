import type { ToolRegistry } from "../tools/registry.ts";

export type GraphProfile = "coding" | "file-research" | "desktop" | "tester";

const PROFILE_TOOLS: Record<GraphProfile, readonly string[]> = {
  coding: ["git_commit", "run_cmd"],
  "file-research": [],
  desktop: ["run_cmd"],
  tester: ["run_cmd"],
};

export function profileTools(profile: GraphProfile | undefined, registry: ToolRegistry): string[] {
  const wanted = PROFILE_TOOLS[profile ?? "coding"] ?? [];
  return wanted.filter((name) => registry.tools.has(name));
}
