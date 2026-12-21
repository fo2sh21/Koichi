import type { EnvCheck, EnvContext } from "./types.ts";
import { describeWindow } from "./windows.ts";

const BUILT_IN_PROVIDERS = new Set(["opencode-go", "deepseek", "anthropic"]);

function parseVersion(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function parseMinimum(engines: string): [number, number, number] | null {
  const full = /(\d+)\.(\d+)\.(\d+)/.exec(engines);
  if (full) return [Number(full[1]), Number(full[2]), Number(full[3])];
  const major = /(\d+)/.exec(engines);
  if (!major) return null;
  return [Number(major[1]), 0, 0];
}

function satisfies(version: string, engines: string): boolean | null {
  const v = parseVersion(version);
  const minimum = parseMinimum(engines);
  if (!v || !minimum) return null;
  for (let i = 0; i < 3; i++) {
    if (v[i]! > minimum[i]!) return true;
    if (v[i]! < minimum[i]!) return false;
  }
  return true;
}

export function checkStateDir(ctx: EnvContext): EnvCheck {
  if (!ctx.stateDirExists) {
    return {
      group: "setup",
      level: "error",
      code: "state-dir-missing",
      message: `state dir missing: ${ctx.stateDir}`,
      fix: "run any koichi command to create it, or check --state-dir",
    };
  }
  if (!ctx.stateDirWritable) {
    return {
      group: "setup",
      level: "error",
      code: "state-dir-unwritable",
      message: `state dir not writable: ${ctx.stateDirError ?? ctx.stateDir}`,
      fix: `check permissions on ${ctx.stateDir}`,
    };
  }
  if (ctx.platform !== "win32" && ctx.stateDirMode !== null && (ctx.stateDirMode & 0o002) !== 0) {
    return {
      group: "setup",
      level: "warn",
      code: "state-dir-world-writable",
      message: `state dir is world-writable: ${ctx.stateDir}`,
      fix: `chmod 700 ${ctx.stateDir}`,
    };
  }
  return { group: "setup", level: "ok", code: "state-dir", message: `state dir ${ctx.stateDir} exists and is writable` };
}

export function checkProviderConfig(ctx: EnvContext): EnvCheck {
  const cfg = ctx.config;
  if (!cfg.found) {
    return {
      group: "setup",
      level: "warn",
      code: "config-missing",
      message: `no provider config at ${cfg.path}`,
      fix: "create it or run the TUI /login to add a provider",
    };
  }
  if (cfg.parseError !== null) {
    return {
      group: "setup",
      level: "error",
      code: "config-parse-error",
      message: `provider config invalid: ${cfg.parseError}`,
      fix: `fix the JSON in ${cfg.path}`,
    };
  }
  if (cfg.providers.length === 0) {
    return {
      group: "setup",
      level: "warn",
      code: "config-no-providers",
      message: `config ${cfg.path} defines no providers`,
      fix: "add a providers entry or run the TUI /login",
    };
  }
  return {
    group: "setup",
    level: "ok",
    code: "config",
    message: `config ${cfg.path} parses (providers: ${cfg.providers.join(", ")})`,
  };
}

export function checkDefaultProvider(ctx: EnvContext): EnvCheck {
  const cfg = ctx.config;
  if (!cfg.found || cfg.parseError !== null) {
    return {
      group: "setup",
      level: "warn",
      code: "default-provider-skipped",
      message: "default provider: skipped (no usable config)",
      fix: "fix the provider config first",
    };
  }
  const spec = cfg.defaultSpec ?? "opencode-go";
  const name = spec.split("/")[0] ?? spec;
  const known = cfg.providers.includes(name) || BUILT_IN_PROVIDERS.has(name);
  if (!known) {
    return {
      group: "setup",
      level: "error",
      code: "default-provider-unknown",
      message: `default provider '${name}' is not configured`,
      fix: `add providers.${name} to ${cfg.path} or pick a configured provider`,
    };
  }
  if (!ctx.keyPresent(name)) {
    const envName = ctx.keyEnvName(name);
    return {
      group: "setup",
      level: "error",
      code: "default-provider-no-key",
      message: `default provider '${name}' has no API key`,
      fix: envName ? `set ${envName} or providers.${name}.apiKey` : `set providers.${name}.apiKey`,
    };
  }
  const model = ctx.defaultModel(name);
  const window = ctx.contextWindow?.(name);
  return {
    group: "setup",
    level: "ok",
    code: "default-provider",
    message: `default provider '${name}' resolves${model ? ` (model ${model})` : ""}${window ? `; ${describeWindow(window)}` : ""}`,
  };
}

export function checkOpenTui(ctx: EnvContext): EnvCheck {
  if (ctx.openTui === null) {
    return { group: "setup", level: "ok", code: "opentui-load", message: "OpenTUI native library is embedded in the binary" };
  }
  const started = ctx.now();
  let result: ReturnType<EnvContext["spawn"]>;
  try {
    result = ctx.spawn(ctx.openTui.cmd, ctx.openTui.args, { timeoutMs: 5000, cwd: ctx.openTui.cwd });
  } catch (e) {
    return {
      group: "setup",
      level: "error",
      code: "opentui-load-failed",
      message: `OpenTUI native library probe crashed: ${e instanceof Error ? e.message : String(e)}`,
      fix: "run bun install in packages/tui",
    };
  }
  const latencyMs = ctx.now() - started;
  if (!result.timedOut && result.status === 0 && result.stdout.includes("opentui-ok")) {
    return {
      group: "setup",
      level: "ok",
      code: "opentui-load",
      message: `OpenTUI native library loads (${latencyMs} ms)`,
    };
  }
  const detail = result.timedOut ? "timed out after 5 s" : (result.stderr.trim() || result.error || `exit ${result.status}`);
  return {
    group: "setup",
    level: "error",
    code: "opentui-load-failed",
    message: `OpenTUI native library failed to load: ${detail}`,
    fix: "run bun install in packages/tui",
  };
}

export function checkBun(ctx: EnvContext): EnvCheck {
  const { bun } = ctx.versions;
  if (bun === null) {
    return {
      group: "setup",
      level: "error",
      code: "bun-unknown",
      message: "bun version unknown (not running under bun?)",
      fix: "run doctor with bun",
    };
  }
  const required = ctx.engines.bun;
  if (required === null) return { group: "setup", level: "ok", code: "bun-version", message: `bun ${bun}` };
  const ok = satisfies(bun, required);
  if (ok !== false) return { group: "setup", level: "ok", code: "bun-version", message: `bun ${bun} satisfies ${required}` };
  return {
    group: "setup",
    level: "error",
    code: "bun-version-mismatch",
    message: `bun ${bun} does not satisfy ${required}`,
    fix: "upgrade bun",
  };
}

export function checkNode(ctx: EnvContext): EnvCheck {
  const { node } = ctx.versions;
  if (node === null) {
    return {
      group: "setup",
      level: "warn",
      code: "node-missing",
      message: "node not found on PATH",
      fix: "install node for helper scripts",
    };
  }
  const required = ctx.engines.node;
  if (required === null) return { group: "setup", level: "ok", code: "node-version", message: `node ${node}` };
  const ok = satisfies(node, required);
  if (ok !== false) return { group: "setup", level: "ok", code: "node-version", message: `node ${node} satisfies ${required}` };
  return {
    group: "setup",
    level: "warn",
    code: "node-version-mismatch",
    message: `node ${node} does not satisfy ${required} (warn only)`,
    fix: "upgrade node when convenient",
  };
}

export function runSetupChecks(ctx: EnvContext): EnvCheck[] {
  return [
    checkStateDir(ctx),
    checkProviderConfig(ctx),
    checkDefaultProvider(ctx),
    checkOpenTui(ctx),
    checkBun(ctx),
    checkNode(ctx),
  ];
}
