import { gitSubcommand, writesOutput } from "./table.ts";

const WRITE_FLAGS = new Set([
  "-o",
  "-O",
  "--output",
  "--out",
  "--out-file",
  "--outDir",
  "--outdir",
  "--target-dir",
  "--prefix",
  "--output-dir",
]);

function flagValue(flag: string, argv: string[], i: number): string | undefined {
  if (WRITE_FLAGS.has(flag)) return argv[i + 1];
  if (flag.startsWith("--")) {
    const eq = flag.indexOf("=");
    if (eq > 0 && WRITE_FLAGS.has(flag.slice(0, eq))) return flag.slice(eq + 1);
  }
  if ((flag.startsWith("-o") || flag.startsWith("-O")) && flag.length > 2 && !flag.startsWith("--")) {
    return flag.slice(2);
  }
  return undefined;
}

function targetDirFlag(argv: string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-t" || a === "--target-directory") {
      const v = argv[i + 1];
      if (v !== undefined) return v;
      return undefined;
    }
    if (a.startsWith("--target-directory=")) return a.slice("--target-directory=".length);
    if (a.length > 2 && a[0] === "-" && a[1] === "t" && a[2] !== "-") return a.slice(2);
  }
  return undefined;
}

function positionalOperands(exeBase: string, argv: string[]): string[] {
  const out: string[] = [];
  let endOfFlags = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (endOfFlags) {
      out.push(a);
      continue;
    }
    if (a === "--") {
      endOfFlags = true;
      continue;
    }
    if (a === "-t" || a === "--target-directory") {
      i++;
      continue;
    }
    if (a.startsWith("--target-directory=")) continue;
    if (a.length > 2 && a[0] === "-" && a[1] === "t" && a[2] !== "-") continue;
    if (a.startsWith("-")) continue;
    if ((exeBase === "robocopy" || exeBase === "xcopy") && a.startsWith("/")) continue;
    out.push(a);
  }
  return out;
}

function findFprintTargets(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-fprint" || a === "-fprint0" || a === "-fls") {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      i++;
    } else if (a === "-fprintf") {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      i += 2;
    }
  }
  return out;
}

export function positionalWriteTargets(exeBase: string, argv: string[]): string[] {
  if (exeBase === "rm" || exeBase === "unlink" || exeBase === "shred" || exeBase === "rmdir") {
    return positionalOperands(exeBase, argv);
  }
  if (exeBase === "touch") {
    return positionalOperands(exeBase, argv);
  }
  if (exeBase === "find") {
    const out = findFprintTargets(argv);
    if (argv.some((a) => a === "-delete")) {
      out.push(...positionalOperands(exeBase, argv));
    }
    return out;
  }
  if (exeBase === "git") return gitDestTargets(argv);
  if (exeBase === "cp" || exeBase === "mv" || exeBase === "install" || exeBase === "ln" || exeBase === "link") {
    const dir = targetDirFlag(argv);
    if (dir !== undefined) return [dir];
    const ops = positionalOperands(exeBase, argv);
    return ops.length > 0 ? [ops[ops.length - 1]!] : [];
  }
  if (exeBase === "rsync") {
    const ops = positionalOperands(exeBase, argv);
    return ops.length > 0 ? [ops[ops.length - 1]!] : [];
  }
  if (exeBase === "robocopy" || exeBase === "xcopy") {
    const ops = positionalOperands(exeBase, argv);
    return ops.length >= 2 ? [ops[1]!] : [];
  }
  if (exeBase === "tee") return positionalOperands(exeBase, argv);
  if (exeBase === "dd") {
    const out: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a.startsWith("of=")) out.push(a.slice("of=".length));
    }
    return out;
  }
  return [];
}

const GIT_VALUED_DEST_FLAGS = new Set([
  "-b",
  "-B",
  "--branch",
  "--depth",
  "--origin",
  "-o",
  "--template",
  "--config",
  "-c",
  "-u",
  "--upload-pack",
  "--receive-pack",
  "--name",
  "--reference",
  "--jobs",
  "-j",
]);

function gitPositionals(args: string[]): string[] {
  const out: string[] = [];
  let endOfFlags = false;
  for (let k = 0; k < args.length; k++) {
    const t = args[k]!;
    if (endOfFlags) {
      out.push(t);
      continue;
    }
    if (t === "--") {
      endOfFlags = true;
      continue;
    }
    if (t.startsWith("-")) {
      if (GIT_VALUED_DEST_FLAGS.has(t)) k++;
      continue;
    }
    out.push(t);
  }
  return out;
}

function gitDestTargets(argv: string[]): string[] {
  const sub = gitSubcommand(argv.slice(1));
  if (sub[0] === "clone") {
    const ops = gitPositionals(sub.slice(1));
    return ops.length >= 2 ? [ops[1]!] : [];
  }
  if (sub[0] === "worktree" && sub[1] === "add") {
    const ops = gitPositionals(sub.slice(2));
    return ops.length >= 1 ? [ops[0]!] : [];
  }
  if (sub[0] === "submodule" && sub[1] === "add") {
    const ops = gitPositionals(sub.slice(2));
    return ops.length >= 2 ? [ops[1]!] : [];
  }
  return [];
}

export function flagWriteValues(exeBase: string, argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (exeBase === "git" && (a === "-C" || a === "--git-dir" || a === "--work-tree")) {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      continue;
    }
    if (exeBase === "git" && (a.startsWith("--git-dir=") || a.startsWith("--work-tree="))) {
      out.push(a.slice(a.indexOf("=") + 1));
      continue;
    }
    if (exeBase === "unzip" && a === "-d") {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      continue;
    }
    if (exeBase === "tar" && (a === "-C" || a === "--file" || a === "--directory")) {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      continue;
    }
    if (exeBase === "tar" && (a.startsWith("--file=") || a.startsWith("--directory="))) {
      out.push(a.slice(a.indexOf("=") + 1));
      continue;
    }
    if (exeBase === "tar" && !a.startsWith("--") && /^-[a-zA-Z]+/.test(a)) {
      const m = /^(-[a-zA-Z]*f)(.*)$/.exec(a);
      if (m) {
        const rest = m[2]!;
        if (rest.length > 0) {
          out.push(rest);
        } else {
          const v = argv[i + 1];
          if (v !== undefined) out.push(v);
        }
        continue;
      }
    }
    if (a === "-o" && !writesOutput(exeBase, a)) continue;
    if (a === "-O" && !writesOutput(exeBase, a)) continue;
    const v = flagValue(a, argv, i);
    if (v !== undefined && v.length > 0) out.push(v);
  }
  return out;
}

export function stageWriteTargets(exeBase: string, argv: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of [...flagWriteValues(exeBase, argv), ...positionalWriteTargets(exeBase, argv)]) {
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}
