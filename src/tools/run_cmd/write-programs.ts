import { stageWriteTargets } from "./stage-write-targets.ts";
import { gitTargets, tarTargets } from "./write-programs-vcs.ts";

export interface RawWriteTarget { path: string; wholeTree: boolean; base?: string; }

const set = (s: string): Set<string> => new Set(s.trim().split(/\s+/));
const plain = (paths: readonly string[], wholeTree = false): RawWriteTarget[] =>
  paths.filter((p) => p.length > 0).map((path) => ({ path, wholeTree }));

const CMD_SWITCH = /^\/(?:[a-z?]|[a-z]:[a-z0-9_-]+)$/i;
const PS_PATH = set("path literalpath filepath");
const PS_PATH_ALL = new Set([...PS_PATH, "destination"]);
const PS_SWITCHES = set(
  "recurse force whatif confirm passthru append noclobber nonewline verbose debug container leaf dynamicparam asbytestream wait usetransaction followsymlink",
);
const PS_VALUED = new Set([...PS_PATH, ...set("destination value encoding inputobject name newname itemtype filter include exclude credential stream erroraction warningaction informationaction errorvariable warningvariable outvariable pipelinevariable progressaction width height delimiter totalcount head tail property displayname")]);

interface HybridScan {
  positionals: string[];
  paths: string[];
  destinations: string[];
  switches: Set<string>;
  flags: string[];
  captured: string[];
}

interface HybridOpts {
  valued?: ReadonlySet<string>;
  targetDir?: boolean;
  captureFlags?: ReadonlySet<string>;
}

function psToken(a: string): { name: string; inline?: string } | null {
  if (!a.startsWith("-") || a.length < 2 || a.startsWith("--")) return null;
  const body = a.slice(1);
  const colon = body.indexOf(":");
  const name = (colon >= 0 ? body.slice(0, colon) : body).toLowerCase();
  if (!PS_PATH_ALL.has(name) && !PS_SWITCHES.has(name) && !PS_VALUED.has(name)) return null;
  return colon >= 0 ? { name, inline: body.slice(colon + 1) } : { name };
}

function scanHybrid(argv: readonly string[], opts: HybridOpts = {}): HybridScan {
  const res: HybridScan = { positionals: [], paths: [], destinations: [], switches: new Set(), flags: [], captured: [] };
  let end = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (end) {
      res.positionals.push(a);
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (CMD_SWITCH.test(a)) {
      res.flags.push(a);
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      res.flags.push(a);
      const ps = psToken(a);
      if (ps !== null) {
        if (PS_SWITCHES.has(ps.name)) {
          if (ps.inline === undefined || !/^(?:false|0|\$false)$/i.test(ps.inline)) res.switches.add(ps.name);
        } else {
          const val = ps.inline ?? (i + 1 < argv.length ? argv[++i] : undefined);
          if (val !== undefined) {
            if (ps.name === "destination") res.destinations.push(val);
            else if (PS_PATH.has(ps.name)) res.paths.push(val);
          }
        }
        continue;
      }
      if (opts.targetDir) {
        if (a === "-t" || a === "--target-directory") {
          const v = argv[++i];
          if (v !== undefined) res.destinations.push(v);
          continue;
        }
        if (a.startsWith("--target-directory=")) {
          res.destinations.push(a.slice("--target-directory=".length));
          continue;
        }
        if (a[1] === "t" && a.length > 2 && a[2] !== "-") {
          res.destinations.push(a.slice(2));
          continue;
        }
      }
      if (a.startsWith("--")) {
        const eq = a.indexOf("=");
        const name = eq > 0 ? a.slice(0, eq) : a;
        if (eq > 0) {
          if (opts.valued?.has(name) && opts.captureFlags?.has(name)) res.captured.push(a.slice(eq + 1));
          continue;
        }
        if (opts.valued?.has(a)) {
          const v = argv[++i];
          if (opts.captureFlags?.has(a) && v !== undefined) res.captured.push(v);
        }
        continue;
      }
      const two = a.slice(0, 2);
      if (opts.valued?.has(a)) {
        const v = argv[++i];
        if (opts.captureFlags?.has(a) && v !== undefined) res.captured.push(v);
      } else if (a.length > 2 && opts.valued?.has(two) && opts.captureFlags?.has(two)) {
        res.captured.push(a.slice(2));
      }
      continue;
    }
    res.positionals.push(a);
  }
  return res;
}

function sedTargets(argv: readonly string[]): RawWriteTarget[] {
  let inPlace = false;
  let scriptFlag = false;
  let end = false;
  const pos: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (end) {
      pos.push(a);
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (a === "--in-place" || a.startsWith("--in-place=")) {
      inPlace = true;
      continue;
    }
    if (a === "--expression" || a === "--file") {
      scriptFlag = true;
      i++;
      continue;
    }
    if (a.startsWith("--expression=") || a.startsWith("--file=")) {
      scriptFlag = true;
      continue;
    }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "i") {
          inPlace = true;
          break;
        }
        if (ch === "e" || ch === "f") {
          scriptFlag = true;
          if (j === a.length - 1) i++;
          break;
        }
      }
      continue;
    }
    pos.push(a);
  }
  return inPlace ? plain(scriptFlag ? pos : pos.slice(1)) : [];
}

function perlTargets(argv: readonly string[]): RawWriteTarget[] {
  let inPlace = false;
  let inline = false;
  let end = false;
  const pos: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (end || !a.startsWith("-") || a === "-") {
      pos.push(a);
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (a.startsWith("--")) continue;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if ("MmIFCDx".includes(ch)) break;
      if (ch === "i") {
        inPlace = true;
        break;
      }
      if (ch === "e" || ch === "E") {
        inline = true;
        if (j === a.length - 1) i++;
        break;
      }
    }
  }
  return inPlace ? plain(inline ? pos : pos.slice(1)) : [];
}

function modeTargets(argv: readonly string[], shortFlags: ReadonlySet<string>, extra: ReadonlySet<string>): RawWriteTarget[] {
  let reference = false;
  let end = false;
  const pos: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (end || !a.startsWith("-") || a.length === 1) {
      pos.push(a);
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      if (name === "--reference") reference = true;
      if (extra.has(name) && eq < 0) i++;
      continue;
    }
    if ([...a.slice(1)].some((ch) => !shortFlags.has(ch))) pos.push(a);
  }
  return plain(reference ? pos : pos.slice(1));
}

const PRETTIER_VALUED = set(
  "--config --ignore-path --parser --plugin --print-width --tab-width --cache-location --log-level --stdin-filepath --prose-wrap --end-of-line --quote-props --arrow-parens --trailing-comma --html-whitespace-sensitivity --vue-indent-script-and-style --range-start --range-end --cursor-offset --config-precedence --embedded-language-formatting --plugin-search-dir",
);

function prettierTargets(argv: readonly string[]): RawWriteTarget[] {
  const scan = scanHybrid(argv, { valued: PRETTIER_VALUED });
  const writes = scan.flags.some((a) => a === "--write" || /^-[A-Za-z]*w[A-Za-z]*$/.test(a));
  return writes ? plain(scan.positionals, true) : [];
}

const ESLINT_VALUED = set(
  "-c --config --ext --ignore-pattern --ignore-path --parser-options --plugin --rule --global --env --cache-location --fix-type -o --output-file -f --format --max-warnings --max-old-space-size --parser --resolve-plugins-relative-to --rulesdir",
);

function eslintTargets(argv: readonly string[]): RawWriteTarget[] {
  const scan = scanHybrid(argv, { valued: ESLINT_VALUED, captureFlags: set("-o --output-file") });
  const out = plain(scan.captured);
  if (scan.flags.some((a) => a === "--fix")) out.push(...plain(scan.positionals, true));
  return out;
}

function findTargets(argv: readonly string[]): RawWriteTarget[] {
  const out: RawWriteTarget[] = [];
  const starts: string[] = [];
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "-H" || a === "-L" || a === "-P" || a.startsWith("-O")) i++;
    else if (a === "-D") i += 2;
    else if (a === "!" || a === "(" || a === "," || a.startsWith("-")) break;
    else starts.push(argv[i++]!);
  }
  if (argv.includes("-delete")) out.push(...plain(starts.length > 0 ? starts : ["."], true));
  for (let j = 1; j < argv.length; j++) {
    const a = argv[j]!;
    if (a === "-fprint" || a === "-fprint0" || a === "-fls") {
      if (argv[j + 1] !== undefined) out.push({ path: argv[++j]!, wholeTree: false });
    } else if (a === "-fprintf") {
      if (argv[j + 1] !== undefined) out.push({ path: argv[j + 1]!, wholeTree: false });
      j += 2;
    }
  }
  return out;
}

function hasRecurse(flags: readonly string[]): boolean {
  return flags.some((f) => {
    const lower = f.toLowerCase();
    if (lower === "-recurse" || lower === "--recursive" || lower === "/s") return true;
    if (psToken(f) !== null) return false;
    return /^-[rR]$/.test(f) || (/^-[A-Za-z]+$/.test(f) && /[rR]/.test(f.slice(1)));
  });
}

function deleteTargets(exe: string, argv: readonly string[]): RawWriteTarget[] {
  const scan = scanHybrid(argv);
  const tree = exe === "rmdir" || exe === "rd" || hasRecurse(scan.flags);
  return plain([...scan.paths, ...scan.destinations, ...scan.positionals], tree);
}

function moveTargets(argv: readonly string[]): RawWriteTarget[] {
  const scan = scanHybrid(argv, { valued: set("-S --suffix"), targetDir: true });
  const sources = [...scan.paths];
  const dests = [...scan.destinations];
  const pos = scan.positionals;
  if (dests.length > 0) sources.push(...pos);
  else if (scan.paths.length > 0 && pos.length > 0) {
    dests.push(pos[0]!);
    sources.push(...pos.slice(1));
  } else if (pos.length >= 2) {
    sources.push(...pos.slice(0, -1));
    dests.push(pos[pos.length - 1]!);
  } else if (pos.length === 1) sources.push(pos[0]!);
  return [...plain(sources, true), ...plain(dests)];
}

function copyTargets(argv: readonly string[]): RawWriteTarget[] {
  const scan = scanHybrid(argv, { valued: set("-S --suffix"), targetDir: true });
  const dests = [...scan.destinations];
  if (dests.length === 0) {
    if (scan.paths.length > 0 && scan.positionals.length > 0) dests.push(scan.positionals[0]!);
    else if (scan.paths.length === 0 && scan.positionals.length >= 2) dests.push(scan.positionals[scan.positionals.length - 1]!);
  }
  return plain(dests);
}

function psPathTargets(argv: readonly string[], wholeTree = false): RawWriteTarget[] {
  const scan = scanHybrid(argv);
  const named = [...scan.paths, ...scan.destinations];
  return plain(named.length > 0 ? named : scan.positionals.slice(0, 1), wholeTree);
}

export function programWriteTargets(exe: string, argv: readonly string[]): RawWriteTarget[] {
  if (exe === "git") return gitTargets(argv);
  if (exe === "tar") return tarTargets(argv);
  if (exe === "sed") return sedTargets(argv);
  if (exe === "perl") return perlTargets(argv);
  if (exe === "truncate") return plain(scanHybrid(argv, { valued: set("-s --size -r --reference") }).positionals);
  if (exe === "mkdir" || exe === "md") {
    const scan = scanHybrid(argv, { valued: set("-m --mode --context") });
    return plain([...scan.positionals, ...scan.paths, ...scan.destinations]);
  }
  if (exe === "chmod") return modeTargets(argv, set("cfvRHLP"), set("--reference"));
  if (exe === "chown") return modeTargets(argv, set("cfvRHLP"), set("--reference --from"));
  if (exe === "prettier") return prettierTargets(argv);
  if (exe === "eslint") return eslintTargets(argv);
  if (exe === "find") return findTargets(argv);
  if (exe === "rm" || exe === "remove-item" || exe === "ri" || exe === "del" || exe === "erase" || exe === "rd" || exe === "rmdir") {
    return deleteTargets(exe, argv);
  }
  if (exe === "mv" || exe === "move" || exe === "move-item" || exe === "mi") return moveTargets(argv);
  if (exe === "cp" || exe === "copy" || exe === "copy-item" || exe === "cpi") return copyTargets(argv);
  if (
    exe === "set-content" ||
    exe === "sc" ||
    exe === "add-content" ||
    exe === "ac" ||
    exe === "out-file" ||
    exe === "clear-content" ||
    exe === "new-item" ||
    exe === "ni"
  ) {
    return psPathTargets(argv);
  }
  if (exe === "ren" || exe === "rename" || exe === "rename-item" || exe === "rni") return psPathTargets(argv, true);
  return stageWriteTargets(exe, [...argv]).map((path) => ({ path, wholeTree: false }));
}

const PKG_VALUED_FLAGS = set("-p --package -c --call --cwd -C --dir --prefix --config --cache --store-dir --registry --filter -F --workspace --mode --tsconfig --jobs -j");

function skipPkgFlags(rest: readonly string[]): string[] | null {
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a.startsWith("--") && a.includes("=")) {
      i++;
      continue;
    }
    if (PKG_VALUED_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      i++;
      continue;
    }
    break;
  }
  return i < rest.length ? [...rest.slice(i)] : null;
}

export function unwrapPackageRunner(argv: readonly string[]): string[] | null {
  if (argv.length === 0) return null;
  const base = (argv[0]!.split(/[/\\]/).pop() ?? "").replace(/\.[^.]+$/, "").toLowerCase();
  const rest = argv.slice(1);
  if (base === "npx" || base === "bunx" || base === "pnpx") return skipPkgFlags(rest);
  if (base === "bun" && rest[0] === "x") return skipPkgFlags(rest.slice(1));
  if (base === "pnpm" || base === "yarn") {
    const after = skipPkgFlags(rest);
    if (after === null) return null;
    if (after[0] === "exec" || after[0] === "dlx") {
      const tail = after[0] === "exec" && after[1] === "--" ? after.slice(2) : after.slice(1);
      return tail.length > 0 ? [...tail] : null;
    }
    return base === "yarn" && after[0] !== "--" ? after : null;
  }
  return null;
}
