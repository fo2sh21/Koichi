import { isProtectedSettingsFolderPath } from "../path-policy.ts";
import { stageWriteTargets } from "./stage-write-targets.ts";
import { gawkTargets, perlTargets, sedTargets } from "./write-programs-inplace.ts";
import { gitTargets, tarTargets } from "./write-programs-vcs.ts";

export interface RawWriteTarget { path: string; wholeTree: boolean; base?: string; folderTarget?: string; }

const set = (s: string): Set<string> => new Set(s.trim().split(/\s+/));
const plain = (paths: readonly string[], wholeTree = false): RawWriteTarget[] =>
  paths.filter((p) => p.length > 0).map((path) => ({ path, wholeTree }));

const CMD_SWITCH = /^\/(?:[a-z?]|[a-z]:[a-z0-9_-]+)$/i;
const WIN_CMD_EXES = new Set(["copy", "move", "xcopy", "robocopy", "del", "erase", "rd", "rmdir", "md", "ren", "rename"]);
const PS_PATH = set("path literalpath filepath");
const PS_PATH_ALL = new Set([...PS_PATH, "destination"]);
const PS_SWITCHES = set("recurse force whatif confirm passthru append noclobber nonewline verbose debug container leaf dynamicparam asbytestream wait usetransaction followsymlink");
const PS_VALUED = new Set([...PS_PATH, ...set("destination value encoding inputobject name newname itemtype filter include exclude credential stream erroraction warningaction informationaction errorvariable warningvariable outvariable pipelinevariable progressaction width height delimiter totalcount head tail property displayname variable")]);

interface HybridScan { positionals: string[]; paths: string[]; destinations: string[]; folderDestinations: string[]; switches: Set<string>; flags: string[]; captured: string[]; }
interface HybridOpts { valued?: ReadonlySet<string>; targetDir?: boolean; captureFlags?: ReadonlySet<string>; psCmdlet?: string; cmdSwitches?: boolean; }

type PsParamKind = "path" | "destination" | "value" | "switch" | "possible";
interface PsParamTable { paths: string[]; destinations: string[]; valued: string[]; switches: string[]; }
const psWords = (s: string): string[] => s.trim().split(/\s+/).filter((w) => w.length > 0);
const psTable = (p: string, d: string, v: string, s: string): PsParamTable => ({
  paths: psWords(p), destinations: psWords(d), valued: psWords(v), switches: psWords(s),
});
const PS_COMMON_VALUED = psWords("erroraction warningaction informationaction errorvariable warningvariable outvariable outbuffer pipelinevariable progressaction");
const PS_COMMON_SWITCHES = psWords("verbose debug whatif confirm");
const PS_CMD_TABLES: Record<string, PsParamTable> = {
  "copy-item": psTable("path literalpath", "destination", "filter include exclude credential", "force recurse container passthru"),
  "move-item": psTable("path literalpath", "destination", "filter include exclude credential", "force passthru"),
  "set-content": psTable("path literalpath", "", "value encoding stream credential filter include exclude", "force nonewline passthru asbytestream"),
  "add-content": psTable("path literalpath", "", "value encoding stream credential filter include exclude", "force nonewline passthru asbytestream"),
  "clear-content": psTable("path literalpath", "", "stream credential filter include exclude", "force"),
  "out-file": psTable("filepath literalpath", "", "encoding width inputobject", "append force noclobber nonewline"),
  "tee-object": psTable("filepath literalpath", "", "inputobject variable encoding", "append"),
  "new-item": psTable("path literalpath", "", "name itemtype value", "force"),
  "rename-item": psTable("path literalpath", "", "newname credential", "force passthru"),
};
const PS_CMD_ALIASES: Record<string, string> = {
  copy: "copy-item", cp: "copy-item", cpi: "copy-item", move: "move-item", mv: "move-item", mi: "move-item",
  sc: "set-content", ac: "add-content", clc: "clear-content", ni: "new-item", ren: "rename-item", rename: "rename-item", rni: "rename-item",
  tee: "tee-object",
};

function resolvePsToken(cmdlet: string, a: string): { name: string; kind: PsParamKind; inline?: string } | null {
  if (!a.startsWith("-") || a.length < 2 || a.startsWith("--")) return null;
  const body = a.slice(1);
  const colon = body.indexOf(":");
  const name = (colon >= 0 ? body.slice(0, colon) : body).toLowerCase();
  const table = PS_CMD_TABLES[PS_CMD_ALIASES[cmdlet] ?? cmdlet];
  if (table === undefined) return null;
  const groups: [Exclude<PsParamKind, "possible">, string[]][] = [
    ["path", table.paths], ["destination", table.destinations],
    ["value", [...table.valued, ...PS_COMMON_VALUED]], ["switch", [...table.switches, ...PS_COMMON_SWITCHES]],
  ];
  for (const [kind, names] of groups) {
    if (names.includes(name)) return colon >= 0 ? { name, kind, inline: body.slice(colon + 1) } : { name, kind };
  }
  const min = cmdlet === "cp" || cmdlet === "mv" || cmdlet === "copy" || cmdlet === "move" || cmdlet === "tee" ? 2 : 1;
  if (name.length < min) return null;
  const matches = new Map<string, Exclude<PsParamKind, "possible">>();
  for (const [kind, names] of groups) for (const n of names) if (n.startsWith(name)) matches.set(n, kind);
  if (matches.size === 0) return null;
  const kind: PsParamKind = matches.size > 1 ? "possible" : matches.values().next().value!;
  return colon >= 0 ? { name, kind, inline: body.slice(colon + 1) } : { name, kind };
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
  const res: HybridScan = { positionals: [], paths: [], destinations: [], folderDestinations: [], switches: new Set(), flags: [], captured: [] };
  const setTarget = (a: string, i: number): number | null => {
    if (!opts.targetDir) return null;
    let v: string | undefined;
    if (a === "-t" || a === "--target-directory") v = argv[++i];
    else if (a.startsWith("--target-directory=")) v = a.slice("--target-directory=".length);
    else if (a[1] === "t" && a.length > 2 && a[2] !== "-") v = a.slice(2);
    else return null;
    if (v !== undefined) { res.destinations.push(v); res.folderDestinations.push(v); }
    return i;
  };
  let end = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (end) { res.positionals.push(a); continue; }
    if (a === "--") { end = true; continue; }
    if (opts.cmdSwitches && CMD_SWITCH.test(a)) { res.flags.push(a); continue; }
    if (a.startsWith("-") && a.length > 1) {
      res.flags.push(a);
      if (opts.psCmdlet !== undefined) {
        const resolved = resolvePsToken(opts.psCmdlet, a);
        if (resolved !== null) {
          if (resolved.kind === "switch") {
            if (resolved.inline === undefined || !/^(?:false|0|\$false)$/i.test(resolved.inline)) res.switches.add(resolved.name);
          } else {
            const val = resolved.inline ?? (i + 1 < argv.length ? argv[++i] : undefined);
            if (val !== undefined) {
              if (resolved.kind === "destination" || resolved.kind === "possible") res.destinations.push(val);
              else if (resolved.kind === "path") res.paths.push(val);
            }
          }
          continue;
        }
      }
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
        const next = setTarget(a, i);
        if (next !== null) { i = next; continue; }
      }
      if (a.startsWith("--")) {
        const eq = a.indexOf("=");
        const name = eq > 0 ? a.slice(0, eq) : a;
        if (eq > 0) {
          if (opts.valued?.has(name) && opts.captureFlags?.has(name)) res.captured.push(a.slice(eq + 1));
        } else if (opts.valued?.has(a)) {
          const v = argv[++i];
          if (opts.captureFlags?.has(a) && v !== undefined) res.captured.push(v);
        }
        continue;
      }
      if (opts.valued?.has(a)) {
        const v = argv[++i];
        if (opts.captureFlags?.has(a) && v !== undefined) res.captured.push(v);
      } else if (a.length > 2 && opts.valued?.has(a.slice(0, 2)) && opts.captureFlags?.has(a.slice(0, 2))) {
        res.captured.push(a.slice(2));
      }
      continue;
    }
    res.positionals.push(a);
  }
  return res;
}

function modeTargets(argv: readonly string[], shortFlags: ReadonlySet<string>, extra: ReadonlySet<string>): RawWriteTarget[] {
  let reference = false, end = false;
  const pos: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (end || !a.startsWith("-") || a.length === 1) { pos.push(a); continue; }
    if (a === "--") { end = true; continue; }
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

const PRETTIER_VALUED = set("--config --ignore-path --parser --plugin --print-width --tab-width --cache-location --log-level --stdin-filepath --prose-wrap --end-of-line --quote-props --arrow-parens --trailing-comma --html-whitespace-sensitivity --vue-indent-script-and-style --range-start --range-end --cursor-offset --config-precedence --embedded-language-formatting --plugin-search-dir");

function prettierTargets(argv: readonly string[]): RawWriteTarget[] {
  const scan = scanHybrid(argv, { valued: PRETTIER_VALUED });
  const writes = scan.flags.some((a) => a === "--write" || /^-[A-Za-z]*w[A-Za-z]*$/.test(a));
  return writes ? plain(scan.positionals, true) : [];
}

const ESLINT_VALUED = set("-c --config --ext --ignore-pattern --ignore-path --parser-options --plugin --rule --global --env --cache-location --fix-type -o --output-file -f --format --max-warnings --max-old-space-size --parser --resolve-plugins-relative-to --rulesdir");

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
  const scan = scanHybrid(argv, { cmdSwitches: WIN_CMD_EXES.has(exe) });
  const tree = exe === "rmdir" || exe === "rd" || hasRecurse(scan.flags);
  return plain([...scan.paths, ...scan.destinations, ...scan.positionals], tree);
}

const operandBase = (p: string): string => {
  const s = p.replace(/[\\/]+$/, "");
  const slash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return slash >= 0 ? s.slice(slash + 1) : s;
};

const trimFolder = (p: string): string => (p === "/" || p === "\\" ? p : p.replace(/[\\/]+$/, "") || p);

const isExplicitFolderSyntax = (dest: string): boolean =>
  /^[\\/]+$/.test(dest) || /[\\/]$/.test(dest) || [".", ".."].includes(operandBase(dest));

const joinDest = (dest: string, name: string): string => {
  const base = trimFolder(dest);
  return dest === "/" || dest === "\\" ? `${dest}${name}` : base.length > 0 ? `${base}/${name}` : name;
};

function folderDestinationTargets(dest: string, sources: readonly string[], folder: boolean): RawWriteTarget[] {
  if (!folder) return plain([dest]);
  const names = [...new Set(sources.map(operandBase).filter((b) => b.length > 0 && b !== "." && b !== ".."))];
  if (names.length === 0) return plain([dest]);
  const folderTarget = trimFolder(dest);
  return names.map((name) => ({ path: joinDest(dest, name), wholeTree: false, folderTarget }));
}

interface CopyMoveOperands { sources: string[]; destinations: string[]; folderDestinations: string[]; }

function copyMoveOperands(argv: readonly string[], exe: string): CopyMoveOperands {
  const scan = scanHybrid(argv, { valued: set("-S --suffix"), targetDir: true, psCmdlet: exe, cmdSwitches: WIN_CMD_EXES.has(exe) });
  const sources = [...scan.paths], destinations = [...scan.destinations], positionals = [...scan.positionals];
  if (destinations.length > 0) sources.push(...positionals);
  else if ((scan.paths.length > 0 && positionals.length > 0) || positionals.length >= 2) {
    destinations.push(positionals.pop()!);
    sources.push(...positionals);
  } else if (positionals.length === 1) sources.push(positionals[0]!);
  return { sources, destinations, folderDestinations: scan.folderDestinations };
}

function expandCopyDestinations(ops: CopyMoveOperands): RawWriteTarget[] {
  return ops.destinations.flatMap((dest) => {
    const folder =
      ops.destinations.length > 1 || ops.sources.length > 1 || ops.folderDestinations.includes(dest) ||
      isProtectedSettingsFolderPath(dest) || isExplicitFolderSyntax(dest);
    return folderDestinationTargets(dest, ops.sources, folder);
  });
}

function moveTargets(argv: readonly string[], exe: string): RawWriteTarget[] {
  const ops = copyMoveOperands(argv, exe);
  return [...plain(ops.sources, true), ...expandCopyDestinations(ops)];
}

function copyTargets(argv: readonly string[], exe: string): RawWriteTarget[] {
  return expandCopyDestinations(copyMoveOperands(argv, exe));
}

function robocopyTargets(argv: readonly string[]): RawWriteTarget[] {
  const ops = scanHybrid(argv, { cmdSwitches: true }).positionals;
  if (ops.length < 2) return plain(ops);
  return ops.length === 2 ? plain([ops[1]!]) : folderDestinationTargets(ops[1]!, ops.slice(2), true);
}

function xcopyTargets(argv: readonly string[]): RawWriteTarget[] {
  const ops = scanHybrid(argv, { cmdSwitches: true }).positionals;
  if (ops.length < 2) return plain(ops);
  return folderDestinationTargets(ops[1]!, [ops[0]!], isExplicitFolderSyntax(ops[1]!) || isProtectedSettingsFolderPath(ops[1]!));
}

const RSYNC_VALUED = set("-e --rsh --exclude --include --filter --exclude-from --include-from --files-from --log-file --password-file --partial-dir --compare-dest --copy-dest --link-dest --backup-dir --suffix --chmod --chown --usermap --groupmap --bwlimit --timeout -B --block-size --out-format --max-size --min-size --max-delete --port --address --rsync-path --temp-dir --protocol --compress-level --skip-compress --iconv -f --from0 --log-file-format --info --debug");

function rsyncTargets(argv: readonly string[]): RawWriteTarget[] {
  const ops = [...scanHybrid(argv, { valued: RSYNC_VALUED }).positionals];
  if (ops.length < 2) return plain(ops);
  const dest = ops.pop()!;
  const folder = ops.length > 1 || isExplicitFolderSyntax(dest) || isProtectedSettingsFolderPath(dest);
  return folderDestinationTargets(dest, ops, folder);
}

function psPathTargets(argv: readonly string[], wholeTree = false, exe?: string): RawWriteTarget[] {
  const scan = scanHybrid(argv, { psCmdlet: exe, cmdSwitches: WIN_CMD_EXES.has(exe ?? "") });
  const named = [...scan.paths, ...scan.destinations];
  return plain(named.length > 0 ? named : scan.positionals.slice(0, 1), wholeTree);
}

const stagePaths = (exe: string, argv: readonly string[]): RawWriteTarget[] => plain(stageWriteTargets(exe, [...argv]));

export function programWriteTargets(exe: string, argv: readonly string[]): RawWriteTarget[] {
  if (exe === "git") return gitTargets(argv);
  if (exe === "tar") return tarTargets(argv);
  if (exe === "robocopy") return robocopyTargets(argv);
  if (exe === "xcopy") return xcopyTargets(argv);
  if (exe === "rsync") return rsyncTargets(argv);
  if (exe === "sed") return sedTargets(argv);
  if (exe === "perl") return perlTargets(argv);
  if (exe === "gawk" || exe === "awk") return [...gawkTargets(argv), ...stagePaths(exe, argv)];
  if (exe === "truncate") return plain(scanHybrid(argv, { valued: set("-s --size -r --reference") }).positionals);
  if (exe === "mkdir" || exe === "md") {
    const scan = scanHybrid(argv, { valued: set("-m --mode --context"), cmdSwitches: WIN_CMD_EXES.has(exe) });
    return plain([...scan.positionals, ...scan.paths, ...scan.destinations]);
  }
  if (exe === "chmod") return modeTargets(argv, set("cfvRHLP"), set("--reference"));
  if (exe === "chown") return modeTargets(argv, set("cfvRHLP"), set("--reference --from"));
  if (exe === "prettier") return prettierTargets(argv);
  if (exe === "eslint") return eslintTargets(argv);
  if (exe === "find") return findTargets(argv);
  if (exe === "rm" || exe === "remove-item" || exe === "ri" || exe === "del" || exe === "erase" || exe === "rd" || exe === "rmdir") return deleteTargets(exe, argv);
  if (exe === "mv" || exe === "move" || exe === "move-item" || exe === "mi") return moveTargets(argv, exe);
  if (exe === "cp" || exe === "copy" || exe === "copy-item" || exe === "cpi") return copyTargets(argv, exe);
  if (["set-content", "sc", "add-content", "ac", "out-file", "clear-content", "new-item", "ni", "tee-object"].includes(exe)) {
    return psPathTargets(argv, false, exe);
  }
  if (exe === "tee") {
    const scan = scanHybrid(argv, { psCmdlet: exe });
    const named = [...scan.paths, ...scan.destinations];
    return plain(named.length > 0 ? named : scan.positionals);
  }
  if (exe === "ren" || exe === "rename" || exe === "rename-item" || exe === "rni") return psPathTargets(argv, true, exe);
  return stagePaths(exe, argv);
}

// Every path a stage may write, for permission checks. The two parsers read arguments differently, so neither may replace the other.
export function gateWriteTargets(exe: string, argv: string[]): string[] {
  const out = new Set(stageWriteTargets(exe, argv));
  for (const t of programWriteTargets(exe, argv)) {
    const join = (path: string): string =>
      t.base !== undefined && !/^(?:\/|\\|[A-Za-z]:[\\/])/.test(path) ? `${t.base.replace(/[\\/]+$/, "")}/${path}` : path;
    out.add(join(t.path));
    if (t.folderTarget !== undefined) out.add(join(t.folderTarget));
  }
  return [...out];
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
