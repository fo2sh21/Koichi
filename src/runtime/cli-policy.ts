import { approvePolicy, loadProjectPolicy, policyFilePath } from "../gateway/policy.ts";
import { defaultRegistry } from "../tools/registry.ts";

export function runPolicyCommand(
  argv: string[],
  opts: { stateDir: string; projectRoot: string },
): { exitCode: number; output: unknown } {
  const sub = argv[0];
  const path = policyFilePath(opts.projectRoot);
  const registryVersion = defaultRegistry().version;
  if (sub === "show") {
    const loaded = loadProjectPolicy(opts.stateDir, opts.projectRoot, registryVersion);
    if (loaded.status === "approved") {
      return { exitCode: 0, output: { path, sha256: loaded.sha256, grants: loaded.grants, status: "approved" } };
    }
    if (loaded.status === "ignored") {
      return { exitCode: 0, output: { path, status: "ignored", reason: loaded.reason } };
    }
    return { exitCode: 0, output: { path, status: "none" } };
  }
  if (sub === "approve") {
    const approved = approvePolicy(opts.stateDir, opts.projectRoot, registryVersion);
    return {
      exitCode: 0,
      output: { path: approved.path, text: approved.text, sha256: approved.sha256, grants: approved.grants, stored: true },
    };
  }
  throw new Error("usage: cli.ts policy <show|approve> [--state-dir dir] [--project-root dir]");
}
