import { parseCommand } from "./parse.ts";

export interface WrapperFlagSpec {
  short: ReadonlySet<string>;
  long: ReadonlySet<string>;
}

const chars = (s: string): ReadonlySet<string> => new Set(s.split(""));
const words = (s: string): ReadonlySet<string> => new Set(s.trim() ? s.trim().split(/\s+/) : []);

export const WRAPPER_SPECS: Record<string, WrapperFlagSpec> = {
  sudo: {
    short: chars("aCcDgphRrTtUu"),
    long: words("--auth-type --close-from --login-class --chdir --group --host --prompt --chroot --role --command-timeout --type --other-user --user"),
  },
  doas: {
    short: chars("Cu"),
    long: words(""),
  },
  stdbuf: {
    short: chars("ioe"),
    long: words("--input --output --error"),
  },
  chroot: {
    short: chars(""),
    long: words("--userspec --groups"),
  },
  setsid: {
    short: chars(""),
    long: words(""),
  },
  pkexec: {
    short: chars(""),
    long: words("--user"),
  },
  runuser: {
    short: chars("ugGcsw"),
    long: words("--user --group --supp-group --command --session-command --shell --whitelist-environment"),
  },
  su: {
    short: chars("gGcsw"),
    long: words("--group --supp-group --command --session-command --shell --whitelist-environment"),
  },
  sg: {
    short: chars("c"),
    long: words("--command"),
  },
  strace: {
    short: chars("oeEpuasPIUSObX"),
    long: words(
      "--output --trace --env --attach --username --abbrev --string-limit --trace-path " +
        "--interruptible --summary-columns --sort-by --summary-syscall-overhead " +
        "--detach-on --argv0 --syscall-limit --const-printing-style",
    ),
  },
  ltrace: {
    short: chars("AabeFlopsux"),
    long: words("--align --config --library --output"),
  },
  xargs: {
    short: chars("nIdaPsElL"),
    long: words("--max-args --replace --delimiter --arg-file --max-procs --max-chars --max-lines"),
  },
  time: {
    short: chars("fo"),
    long: words("--format --output"),
  },
  nice: {
    short: chars("n"),
    long: words("--adjustment"),
  },
  timeout: {
    short: chars("sk"),
    long: words("--signal --kill-after"),
  },
};

export const ENV_SHORT_VALUE_FLAGS = chars("uCa");
export const ENV_LONG_VALUE_FLAGS = words("--unset --chdir --argv0 --block-signal --default-signal --ignore-signal");

export const START_SKIP_FLAGS = words(
  "/b /wait /min /max /low /normal /high /realtime /abovenormal /belownormal /separate /shared /i",
);
export const START_VALUE_FLAGS = words("/d /affinity /node /machine");

export const NU_VALUE_FLAGS = words(
  "-e --execute -I --include-path --config --env-config --log-level --log-target --plugins --plugin-config --threads -m --table-mode",
);

export const NPX_VALUE_FLAGS = words(
  "-p --package --shell --cache --prefix -C --cwd --registry --workspace -w --filter -F --userconfig --script-shell --loglevel --node-options",
);
export const NPM_VALUE_FLAGS = words(
  "-C --prefix --cwd --workspace -w --cache --registry --userconfig --globalconfig --loglevel --script-shell --shell --package -p --config --fetch-timeout --fetch-retries --maxsockets --tag --otp",
);
export const PNPM_VALUE_FLAGS = words(
  "-C --dir --filter -F --store-dir --config --registry --workspace-concurrency --loglevel --reporter -p --package",
);
export const YARN_VALUE_FLAGS = words(
  "--cwd -C --cache-folder --modules-folder --registry --config --network-timeout --mutex -p --package",
);
export const BUN_VALUE_FLAGS = words(
  "-c --config --cwd --env-file -r --preload --tsconfig-override -d --define --loader --extension-order " +
    "--jsx-factory --jsx-fragment --jsx-import-source --jsx-runtime --origin --port --backend " +
    "--conditions --main-fields --platform --target --user-agent --shell",
);
export const UVX_VALUE_FLAGS = words(
  "--from --with --with-editable --with-requirements -p --python --index --default-index --index-url " +
    "--extra-index-url -f --find-links --cache-dir --config-file -C --directory --exclude-newer " +
    "--resolution --prerelease --fork-strategy --keyring-provider --link-mode --color -c --constraints " +
    "--overrides --reinstall-package -P --upgrade-package --refresh-package --project",
);
export const PIPX_VALUE_FLAGS = words("--spec -i --index-url --pip-args --python --preinstall --with --color");

export const PS_EXTRA_ALIASES: Record<string, { name: string; takesValue: boolean }> = {
  w: { name: "windowstyle", takesValue: true },
  ep: { name: "executionpolicy", takesValue: true },
  wd: { name: "workingdirectory", takesValue: true },
  nop: { name: "noprofile", takesValue: false },
  nol: { name: "nologo", takesValue: false },
  noni: { name: "noninteractive", takesValue: false },
  noe: { name: "noexit", takesValue: false },
};

export const SCRIPT_VALUE_FLAGS = words("-c --command --session-command");

export const MAX_UNWRAP_DEPTH = 8;
export const MAX_UNWRAP_VISITS = 64;
const MAX_SPLIT_STAGES = 64;
const MAX_SCRIPT_CHARS = 8000;

export function skipFlagged(rest: readonly string[], from: number, spec: WrapperFlagSpec): number {
  let i = from;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") return i + 1;
    if (a === "-") {
      i++;
      continue;
    }
    if (a.startsWith("--")) {
      if (a.includes("=")) {
        i++;
        continue;
      }
      i += spec.long.has(a) ? 2 : 1;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      let consumed = false;
      for (let j = 1; j < a.length; j++) {
        if (spec.short.has(a[j]!)) {
          i += j === a.length - 1 ? 2 : 1;
          consumed = true;
          break;
        }
      }
      if (!consumed) i++;
      continue;
    }
    break;
  }
  return i;
}

export function stripPackageVersion(pkg: string): string {
  return pkg.replace(/(?!^)@[^/@]*$/, "");
}

export function bunSubcommandIndex(rest: readonly string[]): number {
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") return i + 1;
    if (a.startsWith("--") && a.includes("=")) {
      i++;
      continue;
    }
    if (BUN_VALUE_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function splitOutsideQuotes(script: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let single = false;
  let double = false;
  const src = script.length > MAX_SCRIPT_CHARS ? script.slice(0, MAX_SCRIPT_CHARS) : script;
  for (let i = 0; i < src.length && parts.length < MAX_SPLIT_STAGES; i++) {
    const c = src[i]!;
    if (single) {
      if (c === "'") single = false;
      continue;
    }
    if (double) {
      if (c === "\\" && i + 1 < src.length) {
        i++;
        continue;
      }
      if (c === '"') double = false;
      continue;
    }
    if (c === "'") {
      single = true;
      continue;
    }
    if (c === '"') {
      double = true;
      continue;
    }
    if (c === ";" || c === "\n" || c === "\r") {
      const seg = src.slice(start, i).trim();
      if (seg.length > 0) parts.push(seg);
      start = i + 1;
      continue;
    }
    if (c === "|") {
      const seg = src.slice(start, i).trim();
      if (seg.length > 0) parts.push(seg);
      if (src[i + 1] === "|") i++;
      start = i + 1;
      continue;
    }
    if (c === "&" && src[i + 1] !== ">" && src[i - 1] !== ">" && src[i - 1] !== "<") {
      const seg = src.slice(start, i).trim();
      if (seg.length > 0) parts.push(seg);
      if (src[i + 1] === "&") i++;
      start = i + 1;
    }
  }
  if (parts.length < MAX_SPLIT_STAGES) {
    const tail = src.slice(start).trim();
    if (tail.length > 0) parts.push(tail);
  }
  return parts;
}

export function tokenizeBestEffort(stage: string): string[] {
  const out: string[] = [];
  let word = "";
  let open = false;
  let single = false;
  let double = false;
  for (let i = 0; i < stage.length; i++) {
    const c = stage[i]!;
    if (single) {
      if (c === "'") single = false;
      else word += c;
      continue;
    }
    if (double) {
      if (c === '"' ) {
        double = false;
      } else if (c === "\\" && (stage[i + 1] === '"' || stage[i + 1] === "\\")) {
        word += stage[i + 1]!;
        i++;
      } else {
        word += c;
      }
      continue;
    }
    if (c === "'") {
      single = true;
      open = true;
    } else if (c === '"') {
      double = true;
      open = true;
    } else if (/\s/.test(c)) {
      if (open) {
        out.push(word);
        word = "";
        open = false;
      }
    } else {
      word += c;
      open = true;
    }
  }
  if (open) out.push(word);
  return out;
}

function stageProgram(argv: readonly string[]): string[] {
  const out = [...argv];
  while (out.length > 0) {
    if (out[0]!.startsWith("(")) {
      out[0] = out[0]!.replace(/^\(+/, "");
      out[out.length - 1] = out[out.length - 1]!.replace(/\)+$/, "");
      if (out[0] !== "") continue;
    } else if (out[0] !== "{" && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(out[0]!)) break;
    out.shift();
  }
  return out;
}

export function splitScriptStages(script: string): string[][] {
  return rawScriptStages(script).map(stageProgram).filter((argv) => argv.length > 0);
}

function rawScriptStages(script: string): string[][] {
  if (script.length === 0) return [];
  const parsed = parseCommand(script);
  if (parsed.ok) return parsed.chain.stages.map((s) => [...s.argv]);
  const out: string[][] = [];
  for (const part of splitOutsideQuotes(script)) {
    if (out.length >= MAX_SPLIT_STAGES) break;
    const p = parseCommand(part);
    if (p.ok) {
      for (const s of p.chain.stages) {
        if (out.length >= MAX_SPLIT_STAGES) break;
        out.push([...s.argv]);
      }
    } else {
      const tokens = tokenizeBestEffort(part);
      if (tokens.length > 0) out.push(tokens);
    }
  }
  return out;
}
