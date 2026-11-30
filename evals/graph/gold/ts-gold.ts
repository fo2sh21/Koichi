import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { LspClient } from "./lsp-client.ts";
import { GOLD_KINDS, type GoldDef, type GoldRef, type GoldSet } from "./types.ts";
import { cleanEnv, listGoldFiles, mulberry32, need, parseArgs, rootUriOf, shuffled, uriToRel } from "./util.ts";

const TS_EXTS = [".ts", ".tsx", ".js", ".mjs", ".cjs"];
const PREFERRED = new Set(["function", "method", "class", "constant"]);
const LOCAL_PARENTS = new Set(["function", "method", "constructor"]);

const NUMERIC_KIND: Record<number, string> = {
  2: "module",
  3: "namespace",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  22: "constant",
  23: "interface",
  26: "type",
};

export function normalizeKind(kind: unknown): string | null {
  if (typeof kind === "number") return NUMERIC_KIND[kind] ?? null;
  if (typeof kind === "string") {
    const k = kind.toLowerCase();
    return (GOLD_KINDS as readonly string[]).includes(k) ? k : null;
  }
  return null;
}

interface RawSymbol {
  name: string;
  kind: unknown;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  selectionRange: { start: { line: number; character: number }; end: { line: number; character: number } };
  children?: RawSymbol[];
}

export function flattenSymbols(file: string, items: RawSymbol[], lines: string[]): { defs: GoldDef[]; sites: { line: number; character: number }[] } {
  const defs: GoldDef[] = [];
  const sites: { line: number; character: number }[] = [];
  const walk = (nodes: RawSymbol[], container: string | undefined, localAbove: boolean): void => {
    for (const n of nodes) {
      if ((n as { location?: unknown }).location !== undefined && n.range === undefined) {
        throw new Error("server returned flat SymbolInformation; hierarchical documentSymbol required");
      }
      let kind = normalizeKind(n.kind);
      if (kind === "class" && /^\s*(export\s+)?(declare\s+)?type\b/.test(lines[n.range.start.line] ?? "")) kind = "type";
      if (kind === null) {
        walk(n.children ?? [], container, localAbove);
        continue;
      }
      const def: GoldDef = {
        file,
        name: n.name,
        kind,
        line: n.selectionRange.start.line + 1,
        endLine: n.range.end.line + 1,
        local: localAbove,
      };
      if (container !== undefined) def.container = container;
      defs.push(def);
      sites.push({ line: n.selectionRange.start.line, character: n.selectionRange.start.character });
      walk(n.children ?? [], n.name, localAbove || LOCAL_PARENTS.has(kind));
    }
  };
  walk(items, undefined, false);
  return { defs, sites };
}

function langId(rel: string): string {
  if (rel.endsWith(".ts") || rel.endsWith(".tsx")) return "typescript";
  return "javascript";
}

export async function collectTsGold(opts: {
  root: string;
  repo: string;
  commit: string;
  files: number;
  symbols: number;
  seed: number;
  tscPath: string;
}): Promise<{ set: GoldSet; warnings: string[]; ms: number }> {
  const started = Date.now();
  const warnings: string[] = [];
  const all = listGoldFiles(opts.root, TS_EXTS, ["."], false);
  const rand = mulberry32(opts.seed);
  const picked = shuffled(all, rand).slice(0, opts.files);
  const rootUri = rootUriOf(opts.root);
  const client = new LspClient("node", [opts.tscPath, "--lsp", "--stdio"], opts.root, cleanEnv());
  try {
    await client.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: { textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } } },
    });
    client.notify("initialized", {});
    const defs: GoldDef[] = [];
    const siteByDef: { def: GoldDef; uri: string; line: number; character: number }[] = [];
    for (const rel of picked) {
      const uri = `${rootUri}/${rel.split("/").map(encodeURIComponent).join("/")}`;
      try {
        const text = readFileSync(join(opts.root, rel.split("/").join(sep)), "utf8");
        client.notify("textDocument/didOpen", { textDocument: { uri, languageId: langId(rel), version: 1, text } });
        const raw = (await client.request("textDocument/documentSymbol", { textDocument: { uri } })) as RawSymbol[] | null;
        const { defs: d, sites } = flattenSymbols(rel, raw ?? [], text.split("\n"));
        for (let i = 0; i < d.length; i++) siteByDef.push({ def: d[i]!, uri, line: sites[i]!.line, character: sites[i]!.character });
        defs.push(...d);
      } catch (e) {
        warnings.push(`${rel}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const pref = siteByDef.filter((s) => PREFERRED.has(s.def.kind));
    const rest = siteByDef.filter((s) => !PREFERRED.has(s.def.kind));
    const ordered = [...shuffled(pref, rand), ...shuffled(rest, rand)].slice(0, opts.symbols);
    const sampled = [];
    for (const s of ordered) {
      let refs: GoldRef[] = [];
      try {
        const locs = (await client.request("textDocument/references", {
          textDocument: { uri: s.uri },
          position: { line: s.line, character: s.character },
          context: { includeDeclaration: false },
        })) as { uri: string; range: { start: { line: number; character: number } } }[] | null;
        const seen = new Set<string>();
        for (const l of locs ?? []) {
          const rel = uriToRel(opts.root, l.uri);
          if (rel === null) continue;
          const key = `${rel}:${l.range.start.line + 1}:${l.range.start.character + 1}`;
          if (seen.has(key)) continue;
          seen.add(key);
          refs.push({ file: rel, line: l.range.start.line + 1, col: l.range.start.character + 1 });
        }
        refs.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.col - b.col));
      } catch (e) {
        warnings.push(`refs ${s.def.file}:${s.def.line}: ${e instanceof Error ? e.message : String(e)}`);
      }
      sampled.push({ def: s.def, refs });
    }
    const set: GoldSet = {
      repo: opts.repo,
      commit: opts.commit,
      language: "typescript",
      source: "ts-lsp",
      generatedAt: new Date().toISOString(),
      files: picked,
      defs,
      sampled,
    };
    return { set, warnings, ms: Date.now() - started };
  } finally {
    await client.shutdown();
    client.kill();
  }
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const root = resolve(need(args, "root"));
    const out = resolve(need(args, "out"));
    const harnessRoot = resolve(import.meta.dir, "../../..");
    const tscDefault = join(harnessRoot, "node_modules", "typescript", "bin", "tsc");
    const tscPath = args["tsc"] ?? tscDefault;
    if (!existsSync(tscPath)) throw new Error(`tsc not found at ${tscPath}; pass --tsc <path>`);
    const { set, warnings, ms } = await collectTsGold({
      root,
      repo: args["repo"] ?? "unknown",
      commit: args["commit"] ?? "unknown",
      files: Number(args["files"] ?? "200"),
      symbols: Number(args["symbols"] ?? "100"),
      seed: Number(args["seed"] ?? "1"),
      tscPath,
    });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(set, null, 2)}\n`);
    console.log(`files=${set.files.length} defs=${set.defs.length} sampled=${set.sampled.length} refs=${set.sampled.reduce((n, s) => n + s.refs.length, 0)} ms=${ms} out=${out}`);
    for (const w of warnings) console.error(`warn: ${w}`);
  } catch (e) {
    console.error(`ts-gold failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
