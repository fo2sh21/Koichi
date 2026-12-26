export type PackageUse =
  | { type: "none" }
  | { type: "packages"; specs: string[]; loose: string[] }
  | { type: "unclear"; reason: string };

type Family = "npm" | "python";

const RUNNERS: readonly { words: readonly string[]; family: Family }[] = [
  { words: ["npx"], family: "npm" },
  { words: ["bunx"], family: "npm" },
  { words: ["pnpx"], family: "npm" },
  { words: ["npm", "exec"], family: "npm" },
  { words: ["npm", "x"], family: "npm" },
  { words: ["pnpm", "dlx"], family: "npm" },
  { words: ["yarn", "dlx"], family: "npm" },
  { words: ["bun", "x"], family: "npm" },
  { words: ["bun", "dlx"], family: "npm" },
  { words: ["uvx"], family: "python" },
  { words: ["uv", "tool", "run"], family: "python" },
  { words: ["uv", "x"], family: "python" },
  { words: ["pipx", "run"], family: "python" },
];

const RUNNER_PROGRAMS = new Set(["npm", "pnpm", "yarn", "bun", "uv", "pipx"]);
const PLAIN_FLAGS = new Set(["-y", "--yes", "-q", "--quiet", "--silent", "--bun", "--isolated", "--no-cache", "--no-config"]);
const DENO_SIMPLE_FLAGS = new Set(["-A", "--allow-all", "-q", "--quiet", "--no-check", "--no-lock", "--no-config", "--no-npm", "--no-remote", "--cached-only", "--lock-write", "--unstable"]);
const PACKAGE_FLAGS: Record<Family, ReadonlySet<string>> = {
  npm: new Set(["-p", "--package"]),
  python: new Set(["--from", "--with", "--spec"]),
};
const EXACT: Record<Family, RegExp> = {
  npm: /^(?:@[a-z0-9~_.-]+\/)?[a-z0-9~_.-]+@\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i,
  python: /^[a-z0-9][a-z0-9._-]*(?:\[[a-z0-9._,-]+\])?(?:==|@)\d[0-9a-z]*(?:[.!+-][0-9a-z]+)+$/i,
};

const SHELLS = new Set(["cmd", "sh", "bash", "zsh", "dash", "fish", "powershell", "pwsh", "env", "sudo", "wsl", "nohup", "start"]);
const CONTAINER_FLAGS = new Set(["-i", "-t", "-it", "--rm", "--init", "--interactive", "--tty"]);

function containerImage(args: readonly string[]): boolean {
  if (args[0] !== "run") return false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-e" || arg === "--env") i++;
    else if (!CONTAINER_FLAGS.has(arg) && !arg.startsWith("--env=")) return /^[^-].*@sha256:[0-9a-f]{64}$/i.test(arg);
  }
  return false;
}

function isLocalScript(target: string | undefined): boolean {
  if (!target || target.startsWith("-")) return false;
  if (/^file:/i.test(target) || /^\.{1,2}[\\/]/.test(target) || /^[A-Za-z]:[\\/]/.test(target)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return false;
  if (!target.startsWith("@") && /[\\/]/.test(target)) return true;
  return /\.(?:[cm]?[jt]sx?|pyw?)$/i.test(target);
}

function denoPackages(args: readonly string[]): PackageUse {
  if (args.length === 0) return { type: "unclear", reason: "deno without a script starts an interactive session" };
  const sub = args[0]!;
  if (sub.startsWith("-")) return { type: "unclear", reason: `${sub} before deno's subcommand is not understood` };
  if (sub === "eval") return { type: "unclear", reason: "deno eval runs inline code that cannot be checked" };
  if (sub !== "run") return { type: "unclear", reason: `deno ${sub} cannot be checked` };
  let target: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      target = args[i + 1];
      break;
    }
    if (!arg.startsWith("-")) {
      target = arg;
      break;
    }
    if (DENO_SIMPLE_FLAGS.has(arg) || /^--(?:allow|deny)-[a-z-]+(?:=.*)?$/i.test(arg)) continue;
    return { type: "unclear", reason: `${arg} before the deno script is not understood` };
  }
  if (!target) return { type: "unclear", reason: "no deno script or package is named" };
  if (/^(npm|jsr|https?):/i.test(target)) {
    const name = target.replace(/^(npm|jsr):\/?/i, "");
    return { type: "packages", specs: [target], loose: EXACT.npm.test(name) ? [] : [target] };
  }
  return isLocalScript(target) ? { type: "none" } : { type: "unclear", reason: `deno target ${target} is not understood` };
}

function pythonUsesModule(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--" || arg === "-" || !arg.startsWith("-")) return false;
    if (arg === "-W" || arg === "-X") {
      i++;
      continue;
    }
    if (/^-[WX]/.test(arg)) continue;
    if (arg.startsWith("-c")) return false;
    if (/^-[a-zA-Z]*m/.test(arg)) return true;
  }
  return false;
}

export function shownPackageSpec(spec: string): string {
  return spec
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/?#]+)/i, (_, scheme: string, authority: string) => {
      const at = authority.lastIndexOf("@");
      return `${scheme}${at < 0 ? authority : `…@${authority.slice(at + 1)}`}`;
    })
    .replace(/\?[^#\s]+/g, "?…");
}

export function programName(command: string): string {
  return command.split(/[\\/]/).at(-1)!.replace(/[ .]+$/g, "").replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase();
}

/** Finds the packages a runner such as `npx` would download, and which of them have no exact version. */
export function packagesOf(command: string, args: readonly string[]): PackageUse {
  const program = programName(command);
  if (SHELLS.has(program)) return { type: "unclear", reason: `${program} runs a command that cannot be checked; name the program itself` };
  if (program === "docker" || program === "podman") {
    return containerImage(args) ? { type: "none" } : { type: "unclear", reason: "no container image with a @sha256 digest right after its simple flags" };
  }
  if (program === "deno") return denoPackages(args);
  if (/^pythonw?[\d.]*t?$|^py$/.test(program) && pythonUsesModule(args)) {
    return { type: "unclear", reason: "a Python module started with -m has no version" };
  }
  const words = [program, ...args];
  const runner = RUNNERS.find((r) => r.words.every((w, i) => words[i] === w));
  if (!runner) {
    if (program === "bun" && isLocalScript(args[0])) return { type: "none" };
    if (program === "bun" && args[0] === "run" && isLocalScript(args[1])) return { type: "none" };
    if (program === "uv" && args[0] === "run" && isLocalScript(args[1])) return { type: "none" };
    if (RUNNER_PROGRAMS.has(program)) {
      const what = args[0] ? `${program} ${args[0]}` : program;
      return { type: "unclear", reason: `${what} can start packages or project scripts that cannot be checked` };
    }
    return { type: "none" };
  }
  const rest = words.slice(runner.words.length);
  const specs: string[] = [];
  let named = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") {
      if (!named && rest[i + 1] !== undefined) specs.push(rest[i + 1]!);
      break;
    }
    if (!arg.startsWith("-")) {
      if (!named) specs.push(arg);
      break;
    }
    if (PLAIN_FLAGS.has(arg)) continue;
    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    // An unknown flag may take the next word as its value, which would hide the real package from this check.
    if (!PACKAGE_FLAGS[runner.family].has(flag)) return { type: "unclear", reason: `${flag} before the package name is not understood` };
    const value = eq < 0 ? rest[++i] : arg.slice(eq + 1);
    if (value === undefined) return { type: "unclear", reason: `${flag} has no value` };
    if (flag !== "--with") named = true;
    specs.push(...(flag === "--with" ? value.split(",") : [value]));
  }
  if (specs.length === 0) return { type: "unclear", reason: "no package is named" };
  return { type: "packages", specs, loose: specs.filter((s) => !EXACT[runner.family].test(s)) };
}
