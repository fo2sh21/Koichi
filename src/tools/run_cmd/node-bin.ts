import { isCompiled } from "../../runtime/compiled.ts";
import { resolveExecutable } from "./resolve-exe.ts";

export type NodeBin = { ok: true; file: string } | { ok: false; reason: string };

export function resolveNodeBinFor(
  projectRoot: string,
  env: Record<string, string | undefined>,
  compiled: boolean,
): NodeBin {
  const nodeRes = resolveExecutable("node", { projectRoot, env });
  if (nodeRes.kind === "file") return { ok: true, file: nodeRes.path };
  if (compiled) return { ok: false, reason: "node runtime not found (required to run a node-shimmed command in the compiled binary)" };
  return { ok: true, file: process.execPath };
}

export function resolveNodeBin(projectRoot: string, env: Record<string, string | undefined>): NodeBin {
  return resolveNodeBinFor(projectRoot, env, isCompiled());
}
