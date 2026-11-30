interface Rule {
  glob: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

export interface IgnoreLayer {
  base: string;
  rules: Rule[];
}

const FOLD = process.platform === "win32";

function fold(s: string): string {
  return FOLD ? s.toLowerCase() : s;
}

function esc(c: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c;
}

function ignoreGlob(glob: string): RegExp {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i]!;
    if (c === "*") {
      let j = i;
      while (glob[j] === "*") j++;
      const double = j - i >= 2;
      i = j;
      if (double && glob[i] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += double ? ".*" : "[^/]*";
      continue;
    }
    if (c === "?") re += "[^/]";
    else if (c === "\\" && i + 1 < glob.length) re += esc(glob[++i]!);
    else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end < 0) re += esc(c);
      else {
        let body = glob.slice(i + 1, end);
        const neg = body.startsWith("!") || body.startsWith("^");
        if (neg) body = body.slice(1);
        re += `[${neg ? "^" : ""}${body.replace(/[\\\]^[]/g, "\\$&")}]`;
        i = end;
      }
    } else re += esc(c);
    i++;
  }
  return new RegExp(`${re}$`);
}

export function parseIgnore(base: string, text: string): IgnoreLayer {
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, "");
    if (line === "" || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
      line = line.slice(1);
    }
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.replace(/\/+$/, "");
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    const pattern = fold(anchored || line.startsWith("**") ? line : `**/${line}`);
    try {
      rules.push({ glob: ignoreGlob(pattern), negate, dirOnly });
    } catch {
      continue;
    }
  }
  return { base, rules };
}

export function isIgnored(layers: readonly IgnoreLayer[], rel: string, isDir: boolean): boolean {
  let ignored = false;
  for (const layer of layers) {
    if (layer.base !== "" && !rel.startsWith(`${layer.base}/`)) continue;
    const sub = fold(layer.base === "" ? rel : rel.slice(layer.base.length + 1));
    for (const rule of layer.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.glob.test(sub)) ignored = !rule.negate;
    }
  }
  return ignored;
}
