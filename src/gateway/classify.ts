import type { Classification, EffectClass, ToolContext, ToolDef } from "../tools/contracts.ts";

export function classifyContext(
  projectRoot: string,
  opts: { stateDir?: string; harnessRoot?: string; allowedRoots?: readonly string[]; extraProjectRoots?: readonly string[]; autoTier?: boolean },
  abs?: string,
): ToolContext {
  return {
    projectRoot,
    ...(abs !== undefined ? { abs } : {}),
    ...(opts.stateDir !== undefined ? { stateDir: opts.stateDir } : {}),
    ...(opts.harnessRoot !== undefined ? { harnessRoot: opts.harnessRoot } : {}),
    ...(opts.allowedRoots !== undefined ? { allowedRoots: opts.allowedRoots } : {}),
    ...(opts.extraProjectRoots !== undefined ? { extraProjectRoots: opts.extraProjectRoots } : {}),
    ...(opts.autoTier !== undefined ? { autoTier: opts.autoTier } : {}),
  };
}

export function runClassify(
  def: ToolDef,
  args: unknown,
  ctx: ToolContext,
): { classification: Classification } | { denyReason: string } {
  let result: Classification;
  try {
    result = def.classify!(args, ctx);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { denyReason: `classify failed: ${msg}` };
  }
  if (!def.classifyRange || !def.classifyRange.includes(result.effectClass)) {
    return { denyReason: `classify returned undeclared class ${result.effectClass}` };
  }
  return { classification: result };
}

export function finalClassification(
  def: ToolDef,
  base: Classification | undefined,
  finalClass: EffectClass,
  inProjectRoot: boolean,
): Classification {
  const outsideWrite = def.tier === "write" && !inProjectRoot;
  if (base) {
    const { outsideReadOnly, ...rest } = base;
    return {
      ...rest,
      ...(outsideReadOnly === true && finalClass === "process_spawn" ? { outsideReadOnly } : {}),
      effectClass: finalClass,
      readOnly: finalClass === "read" ? base.readOnly : false,
      outsideWrite: base.outsideWrite || outsideWrite,
    };
  }
  return {
    effectClass: finalClass,
    readOnly: finalClass === "read",
    grantKey: def.name,
    outsideWrite,
    runsProjectCode: false,
  };
}
