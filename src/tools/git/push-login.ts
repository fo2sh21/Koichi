import { spawnSync } from "node:child_process";
import { hardenGitArgs } from "./hardened.ts";
import { configProbeEnv } from "./identity.ts";
import { gitSubcommand } from "../run_cmd/table.ts";

const BLANK_HELPER = "credential.helper=";

// A repo that sets these could send the login through its own proxy or past the certificate check, or have the login helper log or store it elsewhere. Submodules have their own config, which is not read here.
const REPO_UNSAFE_KEYS = /^(credential\.|http\..*(ssl|proxy|curloptresolve)|remote\..*\.proxy|push\.recursesubmodules$|submodule\.recurse$)/i;

interface ConfigEntry {
  scope: string;
  key: string;
  value: string;
}

function readEntries(gitBin: string, globals: readonly string[], cwd: string, emptyHooksDir: string, env: Record<string, string>): ConfigEntry[] {
  const args = [...globals, "config", "-z", "--show-scope", "--get-regexp", "^(credential|http|remote|push|submodule)\\."];
  const proc = spawnSync(gitBin, hardenGitArgs(args, emptyHooksDir), { cwd, env, shell: false, windowsHide: true, timeout: 15000, encoding: "utf8" });
  if (proc.error || proc.status !== 0) return [];
  const parts = String(proc.stdout ?? "").split("\0");
  const entries: ConfigEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const entry = parts[i + 1]!;
    const nl = entry.indexOf("\n");
    entries.push({ scope: parts[i]!, key: nl < 0 ? entry : entry.slice(0, nl), value: nl < 0 ? "" : entry.slice(nl + 1) });
  }
  return entries;
}

export function withPushLogin(
  spec: { args: string[]; env: Record<string, string> },
  opts: { gitBin: string; gitArgs: string[]; cwd: string; emptyHooksDir: string; projectRoot: string; source?: Record<string, string | undefined> },
): { args: string[]; env: Record<string, string> } {
  const pushAt = opts.gitArgs.length - gitSubcommand(opts.gitArgs).length;
  if (opts.gitArgs.slice(pushAt).some((a) => a.startsWith("--recu"))) return spec;
  const probeEnv = configProbeEnv(opts.projectRoot, opts.source ?? process.env);
  const entries = readEntries(opts.gitBin, opts.gitArgs.slice(0, pushAt), opts.cwd, opts.emptyHooksDir, probeEnv);
  const own = (e: ConfigEntry) => e.scope === "system" || e.scope === "global" || e.scope === "command";
  const login = entries.filter((e) => own(e) && e.scope !== "command" && /^credential\./i.test(e.key));
  if (!login.some((e) => /\.helper$/i.test(e.key) && e.value !== "")) return spec;
  if (entries.some((e) => !own(e) && REPO_UNSAFE_KEYS.test(e.key))) return spec;
  const blankAt = spec.args.indexOf(BLANK_HELPER);
  if (blankAt < 1) return spec;
  // Env config is read before -c, so the blank that drops the repo's own helpers moves to the front of the env list. A helper can hold a secret, so it stays out of the arguments.
  const args = spec.args.filter((_, i) => i !== blankAt && i !== blankAt - 1);
  const env: Record<string, string> = { ...spec.env, GCM_INTERACTIVE: "never" };
  let count = Number(env["GIT_CONFIG_COUNT"] ?? "0");
  for (const { key, value } of [{ key: "credential.helper", value: "" }, ...login]) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  env["GIT_CONFIG_COUNT"] = String(count);
  return { args, env };
}
