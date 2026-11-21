import { statSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  deriveValidate,
  resolveInAllowedRoots,
  rootRealOf,
  type ResolvedTarget,
  type ToolDef,
} from "../contracts.ts";
import { classifyCommand } from "./classify.ts";
import { foldRunCmd, runRunCmd } from "./exec.ts";
import { parseCommand } from "./parse.ts";
import { resolveExecutable } from "./resolve-exe.ts";

export const runCmdInputSchema = z.strictObject({
  command: z.string().min(1).max(8000),
  cwd: z.string().optional(),
  timeoutSeconds: z.number().int().positive().max(3600).optional(),
  stallSeconds: z.number().int().positive().max(3600).optional(),
});

export type RunCmdArgs = {
  command: string;
  cwd?: string;
  timeoutSeconds?: number;
  stallSeconds?: number;
};

type CheckOk = ResolvedTarget & { inProjectRoot: boolean; matchedRootReal: string };

function checkRunCmd(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[] },
): CheckOk | { reason: string } {
  const rootReal = rootRealOf(projectRoot) ?? resolve(projectRoot);
  const base = { inProjectRoot: true, matchedRootReal: rootReal };
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  if (typeof rec.command !== "string" || rec.command.length === 0) {
    return { reason: "command must be a non-empty string" };
  }
  if (rec.cwd !== undefined) {
    if (typeof rec.cwd !== "string" || rec.cwd.length === 0) return { reason: "cwd must be a non-empty string" };
    const r = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], rec.cwd);
    if (r.status === "escape" || r.status === "unreadable") {
      return { reason: `cwd escapes allowed roots: ${rec.cwd}` };
    }
  }
  const parsed = parseCommand(rec.command);
  if (!parsed.ok) return { abs: rootReal, size: 0, exists: false, ...base };
  let abs = rootReal;
  for (const stage of parsed.chain.stages) {
    const res = resolveExecutable(stage.argv[0]!, { projectRoot, env: process.env });
    if (res.kind === "refused") return { reason: res.reason };
    if (abs === rootReal) abs = res.kind === "node-shim" ? res.script : res.path;
  }
  let size = 0;
  try {
    size = statSync(abs).size;
  } catch {
    size = 0;
  }
  return { abs, size, exists: true, ...base };
}

export const runCmdTool: ToolDef = {
  name: "run_cmd",
  version: "1.0.0",
  description: "Run a command without a shell; outside writes and publish/push/send ask first.",
  inputSchema: runCmdInputSchema,
  schemaVersion: 1,
  tier: "spawn",
  classify: (args, ctx) => {
    const rec = args as Record<string, unknown>;
    return classifyCommand(rec.command as string, {
      projectRoot: ctx.projectRoot,
      cwd: typeof rec.cwd === "string" ? rec.cwd : undefined,
    });
  },
  classifyRange: ["process_spawn", "network_call", "external_service", "opaque"],
  validate: deriveValidate(runCmdInputSchema, (args, projectRoot) => {
    const r = checkRunCmd(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkRunCmd(args, projectRoot, opts),
  run: (args, ctx) => runRunCmd(args, ctx),
  fold: (result, maxChars) => foldRunCmd(result, maxChars),
};
