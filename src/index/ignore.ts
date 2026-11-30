import { globToRegExp } from "../tools/search_common.ts";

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
      rules.push({ glob: globToRegExp(pattern), negate, dirOnly });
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
