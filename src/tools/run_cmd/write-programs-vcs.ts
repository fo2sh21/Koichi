import type { RawWriteTarget } from "./write-programs.ts";

const set = (s: string): Set<string> => new Set(s.trim().split(/\s+/));
const plain = (paths: readonly string[], wholeTree = false): RawWriteTarget[] =>
  paths.filter((p) => p.length > 0).map((path) => ({ path, wholeTree }));

const GIT_GLOBAL_VALUED = set("-c --git-dir --work-tree --namespace --super-prefix --config-env --exec-path --attr-source");
const GIT_SUB_VALUED = set(
  "-b -B --branch --depth --origin -o --template --config -c -u --upload-pack --receive-pack --name --reference --jobs -j --reason --separate-git-dir --filter --shallow-since --shallow-exclude",
);

function joinBase(prev: string | undefined, dir: string): string {
  if (dir.startsWith("/") || dir.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(dir)) return dir;
  return prev === undefined ? dir : `${prev.replace(/[\\/]+$/, "")}/${dir}`;
}

function gitOperands(args: readonly string[], valued: ReadonlySet<string> = GIT_SUB_VALUED): string[] {
  const out: string[] = [];
  let end = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (end) {
      out.push(a);
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (a.startsWith("--")) {
      if (!a.includes("=") && valued.has(a)) i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (valued.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function gitRmTargets(args: readonly string[]): RawWriteTarget[] {
  let recursive = false;
  let dry = false;
  let end = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (end) {
      pos.push(a);
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (a === "--pathspec-from-file") {
      i++;
      continue;
    }
    if (a.startsWith("--pathspec-from-file=")) continue;
    if (a.startsWith("-") && a.length > 1) {
      if (a === "-n" || a === "--dry-run") dry = true;
      if (a === "-r" || a === "-R" || a === "--recursive" || (/^-[A-Za-z]+$/.test(a) && /[rR]/.test(a.slice(1)))) recursive = true;
      continue;
    }
    pos.push(a);
  }
  return dry ? [] : plain(pos, recursive);
}

function gitRestoreTargets(args: readonly string[]): RawWriteTarget[] {
  let staged = false;
  let worktree = false;
  let end = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (end) {
      pos.push(a);
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (a === "--staged") {
      staged = true;
      continue;
    }
    if (a === "--worktree") {
      worktree = true;
      continue;
    }
    if (a === "--source" || a === "--conflict" || a === "--pathspec-from-file") {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "S") staged = true;
        else if (ch === "W") worktree = true;
        else if (ch === "s") {
          if (j === a.length - 1) i++;
          break;
        }
      }
      continue;
    }
    pos.push(a);
  }
  return staged && !worktree ? [] : plain(pos, true);
}

function gitCleanTargets(args: readonly string[]): RawWriteTarget[] {
  let dry = false;
  let end = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (end) {
      pos.push(a);
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (a === "--dry-run") {
      dry = true;
      continue;
    }
    if (a === "-e" || a === "--exclude" || a === "--pathspec-from-file") {
      i++;
      continue;
    }
    if (a.startsWith("--exclude=") || a.startsWith("--pathspec-from-file=")) continue;
    if (a.startsWith("-") && a.length > 1) {
      if (/^-[A-Za-z]+$/.test(a) && a.slice(1).includes("n")) dry = true;
      continue;
    }
    pos.push(a);
  }
  return dry ? [] : plain(pos.length > 0 ? pos : ["."], true);
}

export function gitTargets(argv: readonly string[]): RawWriteTarget[] {
  let base: string | undefined;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-C") {
      if (argv[i + 1] === undefined) return [];
      base = joinBase(base, argv[i + 1]!);
      i += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2) {
      base = joinBase(base, a.slice(2));
      i++;
      continue;
    }
    if (GIT_GLOBAL_VALUED.has(a)) {
      i += 2;
      continue;
    }
    if (/^(?:--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--exec-path|--attr-source)=/.test(a) || (a.startsWith("-") && a !== "--")) {
      i++;
      continue;
    }
    break;
  }
  if (i >= argv.length) return [];
  const sub = argv[i]!.toLowerCase();
  const rest = argv.slice(i + 1);
  let targets: RawWriteTarget[] = [];
  if (sub === "rm") targets = gitRmTargets(rest);
  else if (sub === "mv") {
    const ops = gitOperands(rest);
    if (ops.length >= 2) targets = [...plain(ops.slice(0, -1), true), ...plain([ops[ops.length - 1]!])];
    else if (ops.length === 1) targets = plain(ops, true);
  } else if (sub === "checkout") {
    const dash = rest.indexOf("--");
    if (dash >= 0) targets = plain(rest.slice(dash + 1), true);
    else if (!rest.some((a) => /^(?:-[bBt]|--orphan|--track|--detach)/.test(a))) targets = plain(gitOperands(rest), true);
  } else if (sub === "restore") targets = gitRestoreTargets(rest);
  else if (sub === "clean") targets = gitCleanTargets(rest);
  else if (sub === "clone") {
    const ops = gitOperands(rest);
    if (ops.length >= 2) targets = plain([ops[1]!]);
  } else if (sub === "worktree" && rest[0] === "add") {
    const ops = gitOperands(rest.slice(1));
    if (ops.length >= 1) targets = plain([ops[0]!]);
  } else if (sub === "submodule" && rest[0] === "add") {
    const ops = gitOperands(rest.slice(1));
    if (ops.length >= 2) targets = plain([ops[1]!]);
  }
  return base === undefined ? targets : targets.map((t) => ({ ...t, base }));
}

export function tarTargets(argv: readonly string[]): RawWriteTarget[] {
  let write = false;
  let extract = false;
  const files: string[] = [];
  const dirs: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const bundled = i === 1 && /^[A-Za-z]+$/.test(argv[1]!);
    const a = bundled ? `-${argv[1]}` : argv[i]!;
    if (a === "--") break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      const val = eq > 0 ? a.slice(eq + 1) : name === "--file" || name === "--directory" ? argv[++i] : undefined;
      if (name === "--create" || name === "--append" || name === "--update" || name === "--catenate" || name === "--concatenate") write = true;
      else if (name === "--extract" || name === "--get") extract = true;
      else if (name === "--file" && val !== undefined) files.push(val);
      else if (name === "--directory" && val !== undefined) dirs.push(val);
      continue;
    }
    if (!a.startsWith("-") || a.length < 2) continue;
    const body = a.slice(1);
    for (let j = 0; j < body.length; j++) {
      const ch = body[j]!;
      if (ch === "c" || ch === "r" || ch === "u" || ch === "A") write = true;
      else if (ch === "x") extract = true;
      else if (ch === "f" || ch === "C") {
        const val = !bundled && j + 1 < body.length ? body.slice(j + 1) : argv[++i];
        if (val !== undefined) {
          if (ch === "f") files.push(val);
          else dirs.push(val);
        }
        if (!bundled) break;
      }
    }
  }
  if (write) return plain(files);
  if (extract) return plain(dirs.length > 0 ? dirs : ["."]);
  return [];
}
