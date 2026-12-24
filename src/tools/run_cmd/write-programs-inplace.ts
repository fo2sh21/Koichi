import type { RawWriteTarget } from "./write-programs.ts";

const plain = (paths: readonly string[]): RawWriteTarget[] =>
  paths.filter((p) => p.length > 0).map((path) => ({ path, wholeTree: false }));

// GNU sed accepts shortened long options, so --in-pl edits in place too.
export function sedTargets(argv: readonly string[]): RawWriteTarget[] {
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
    if (/^--i/.test(a)) {
      inPlace = true;
      continue;
    }
    if (/^--(?:e|fi)[a-z]*$/.test(a)) {
      scriptFlag = true;
      i++;
      continue;
    }
    if (/^--(?:e|fi)[a-z]*=/.test(a)) {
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

export function perlTargets(argv: readonly string[]): RawWriteTarget[] {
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

export function gawkTargets(argv: readonly string[]): RawWriteTarget[] {
  let inPlace = false;
  let program = false;
  const pos: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      pos.push(a);
      continue;
    }
    const m = /^(-[ifveFEl]|--(?:include|file|assign|source|field-separator|exec|load))(?:=?(.*))$/s.exec(a);
    if (!m) continue;
    const value = m[2] !== "" ? m[2] : argv[++i];
    if ((m[1] === "-i" || m[1] === "--include") && /(?:^|[\\/])inplace(?:\.awk)?$/.test(value ?? "")) inPlace = true;
    if (/^(?:-[feE]|--(?:file|source|exec))$/.test(m[1]!)) program = true;
  }
  return inPlace ? plain(program ? pos : pos.slice(1)) : [];
}
