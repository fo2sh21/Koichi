import type Parser from "web-tree-sitter";
import { loadGrammar } from "../tools/ast-gate.ts";
import { JS_TAGS } from "./queries/javascript.ts";
import { JS_PATCH, JS_SCOPES, PY_PATCH, PY_SCOPES, TS_PATCH } from "./queries/patches.ts";
import { PY_TAGS } from "./queries/python.ts";
import { TS_TAGS } from "./queries/typescript.ts";

export interface ExtractedDef {
  name: string;
  kind: string;
  qualified: string;
  local: boolean;
  parent: number | null;
  line: number;
  endLine: number;
  start: number;
  end: number;
}

export interface ExtractedRef {
  name: string;
  kind: string;
  line: number;
}

export interface Extraction {
  defs: ExtractedDef[];
  refs: ExtractedRef[];
  imports: string[];
  parseErrors: number;
}

const LANGS: Record<string, { wasm: string; queries: string[] }> = {
  typescript: { wasm: "tree-sitter-typescript.wasm", queries: [JS_TAGS, TS_TAGS, TS_PATCH, JS_SCOPES] },
  tsx: { wasm: "tree-sitter-tsx.wasm", queries: [JS_TAGS, TS_TAGS, TS_PATCH, JS_SCOPES] },
  javascript: { wasm: "tree-sitter-javascript.wasm", queries: [JS_TAGS, JS_PATCH, JS_SCOPES] },
  python: { wasm: "tree-sitter-python.wasm", queries: [PY_TAGS, PY_PATCH, PY_SCOPES] },
};

export const EXTRACT_LANGS: readonly string[] = Object.keys(LANGS);

const KIND_RANK = ["class", "interface", "enum", "type", "constructor", "method", "function", "module", "field", "property", "constant", "variable"];
const LOCAL_PARENTS = new Set(["function", "method", "constructor", "anon"]);
const MAX_NAME = 200;

interface Loaded {
  parser: Parser;
  queries: Parser.Query[];
}

const loaded = new Map<string, Promise<Loaded>>();

async function load(lang: string): Promise<Loaded> {
  const spec = LANGS[lang];
  if (!spec) throw new Error(`no extractor for ${lang}`);
  let p = loaded.get(lang);
  if (!p) {
    p = (async () => {
      const language = await loadGrammar(spec.wasm);
      const { default: ParserCtor } = await import("web-tree-sitter");
      const parser = new ParserCtor();
      parser.setLanguage(language);
      return { parser, queries: spec.queries.map((q) => language.query(q)) };
    })();
    loaded.set(lang, p);
    p.catch(() => loaded.delete(lang));
  }
  return p;
}

function countErrors(root: Parser.SyntaxNode): number {
  if (!root.hasError) return 0;
  let n = 0;
  const stack = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node.type === "ERROR" || node.isMissing) n++;
    else if (node.hasError) for (const c of node.children) stack.push(c);
  }
  return n;
}

interface Raw {
  name: string;
  kind: string;
  line: number;
  endLine: number;
  start: number;
  end: number;
}

function kindOf(role: string, node: Parser.SyntaxNode, name: string, lang: string): string {
  if (role === "default") return node.type === "class" ? "class" : "function";
  if (role === "method" && name === "constructor" && lang !== "python") return "constructor";
  return role;
}

function collect(lang: string, tree: Parser.Tree, queries: Parser.Query[]): { raw: Raw[]; refs: ExtractedRef[] } {
  const raw: Raw[] = [];
  const refs: ExtractedRef[] = [];
  for (const q of queries) {
    for (const m of q.matches(tree.rootNode)) {
      let name: Parser.SyntaxNode | undefined;
      let role: string | undefined;
      let node: Parser.SyntaxNode | undefined;
      for (const c of m.captures) {
        if (c.name === "scope.anon") {
          const at = c.node.startPosition.row + 1;
          raw.push({ name: `<${c.node.type === "arrow_function" ? "arrow" : "fn"}@L${at}>`, kind: "anon", line: at, endLine: c.node.endPosition.row + 1, start: c.node.startIndex, end: c.node.endIndex });
        } else if (c.name === "name") name = c.node;
        else if (c.name.startsWith("definition.") || c.name.startsWith("reference.")) {
          role = c.name;
          node = c.node;
        }
      }
      if (!role || !node) continue;
      if (role.startsWith("reference.")) {
        if (name && name.text.length <= MAX_NAME) refs.push({ name: name.text, kind: role.slice(10), line: name.startPosition.row + 1 });
        continue;
      }
      const r = role.slice(11);
      const text = r === "default" ? "default" : name?.text;
      if (!text || text.length > MAX_NAME) continue;
      const at = r === "default" ? node : name!;
      raw.push({ name: text, kind: kindOf(r, node, text, lang), line: at.startPosition.row + 1, endLine: node.endPosition.row + 1, start: node.startIndex, end: node.endIndex });
    }
  }
  return { raw, refs };
}

function dedup(raw: Raw[]): Raw[] {
  const best = new Map<string, Raw>();
  for (const d of raw) {
    const k = `${d.name}\n${d.line}`;
    const cur = best.get(k);
    if (!cur || KIND_RANK.indexOf(d.kind) < KIND_RANK.indexOf(cur.kind) || (d.kind === cur.kind && d.end - d.start > cur.end - cur.start)) best.set(k, d);
  }
  return [...best.values()].sort((a, b) => a.start - b.start || b.end - a.end || Number(a.kind === "anon") - Number(b.kind === "anon"));
}

function nest(lang: string, sorted: Raw[]): ExtractedDef[] {
  const out: ExtractedDef[] = [];
  const stack: number[] = [];
  for (const d of sorted) {
    while (stack.length > 0 && out[stack[stack.length - 1]!]!.end <= d.start) stack.pop();
    let parent = stack.length > 0 ? stack[stack.length - 1]! : null;
    if (parent !== null && d.kind === "field" && out[parent]!.kind === "constructor") parent = out[parent]!.parent;
    const p = parent === null ? undefined : out[parent];
    let kind = d.kind;
    if (lang === "python" && p?.kind === "class" && kind === "function") kind = "method";
    if (lang === "python" && p === undefined && kind === "constant" && d.name !== d.name.toUpperCase()) kind = "variable";
    const local = p !== undefined && (p.local || LOCAL_PARENTS.has(p.kind));
    out.push({ ...d, kind, parent, local, qualified: p ? `${p.qualified}.${d.name}` : d.name });
    stack.push(out.length - 1);
  }
  return out;
}

function dropScopes(all: ExtractedDef[]): ExtractedDef[] {
  const index = new Map<number, number>();
  const kept: ExtractedDef[] = [];
  all.forEach((d, i) => {
    if (d.kind === "anon") return;
    index.set(i, kept.length);
    kept.push(d);
  });
  return kept.map((d) => {
    let p = d.parent;
    while (p !== null && all[p]!.kind === "anon") p = all[p]!.parent;
    return { ...d, parent: p === null ? null : index.get(p)! };
  });
}

export async function extract(lang: string, text: string): Promise<Extraction> {
  const { parser, queries } = await load(lang);
  const tree = parser.parse(text);
  try {
    const { raw, refs } = collect(lang, tree, queries);
    const uniq = [...new Map(refs.map((r) => [`${r.name}
${r.kind}
${r.line}`, r])).values()];
    uniq.sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.kind < b.kind ? -1 : 1));
    return { defs: dropScopes(nest(lang, dedup(raw))), refs: uniq, imports: importStems(lang, text), parseErrors: countErrors(tree.rootNode) };
  } finally {
    tree.delete();
  }
}

export function fileStem(path: string): string {
  const parts = path.replaceAll("\\", "/").split("/");
  const base = (parts.pop() ?? "").replace(/(\.d)?\.[mc]?[jt]sx?$|\.pyi?$/i, "");
  return (base === "index" || base === "__init__" ? parts.pop() ?? base : base).toLowerCase();
}

export function importStems(lang: string, text: string): string[] {
  const out = new Set<string>();
  if (lang === "python") {
    for (const m of text.matchAll(/^\s*(?:from\s+([.\w]+)\s+import\s+([\w, ()]+)|import\s+([\w.]+))/gm)) {
      const mod = m[1] ?? m[3] ?? "";
      const last = mod.split(".").filter((x) => x !== "").pop();
      if (last) out.add(last.toLowerCase());
      if (m[2] && /^\.+$/.test(mod)) for (const n of m[2].split(/[,()\s]+/)) if (n) out.add(n.toLowerCase());
    }
  } else {
    for (const m of text.matchAll(/(?:\bfrom|\bimport|\brequire\(|\bimport\()\s*['"]([^'"]+)['"]/g)) out.add(fileStem(m[1]!));
  }
  return [...out].sort();
}

export function handles(rel: string, defs: readonly ExtractedDef[]): string[] {
  const seen = new Map<string, number>();
  return defs.map((d) => {
    const n = (seen.get(d.qualified) ?? 0) + 1;
    seen.set(d.qualified, n);
    return `${rel}#${d.qualified}${n > 1 ? `~${n}` : ""}`;
  });
}
