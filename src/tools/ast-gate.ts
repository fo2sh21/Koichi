import Parser from "web-tree-sitter";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isCompiled } from "../runtime/compiled.ts";

const GRAMMARS: Record<string, string> = {
  ".ts": "tree-sitter-typescript.wasm",
  ".tsx": "tree-sitter-tsx.wasm",
  ".js": "tree-sitter-javascript.wasm",
  ".jsx": "tree-sitter-tsx.wasm",
  ".mjs": "tree-sitter-javascript.wasm",
  ".cjs": "tree-sitter-javascript.wasm",
  ".json": "tree-sitter-json.wasm",
  ".py": "tree-sitter-python.wasm",
  ".go": "tree-sitter-go.wasm",
  ".rs": "tree-sitter-rust.wasm",
  ".css": "tree-sitter-css.wasm",
  ".html": "tree-sitter-html.wasm",
  ".yaml": "tree-sitter-yaml.wasm",
  ".yml": "tree-sitter-yaml.wasm",
  ".toml": "tree-sitter-toml.wasm",
  ".sh": "tree-sitter-bash.wasm",
};

const wasmDir = (): string => {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("tree-sitter-wasms/package.json")), "out");
};

let initPromise: Promise<void> | null = null;

async function ensureInit(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      if (isCompiled()) {
        const { EMBEDDED_CORE_WASM } = await import("./ast-embed.ts");
        await Parser.init({ wasmBinary: EMBEDDED_CORE_WASM });
      } else {
        await Parser.init();
      }
    })();
  }
  await initPromise;
}

async function wasmBytes(wasmFile: string): Promise<Uint8Array> {
  if (isCompiled()) {
    const { EMBEDDED_GRAMMARS } = await import("./ast-embed.ts");
    const bytes = EMBEDDED_GRAMMARS[wasmFile];
    if (!bytes) throw new Error(`missing embedded grammar: ${wasmFile}`);
    return bytes;
  }
  return readFileSync(wasmPath(wasmFile));
}
const languageCache = new Map<string, Parser.Language>();

const wasmPath = (wasmFile: string): string => join(wasmDir(), wasmFile).replaceAll("\\", "/");

export function grammarForPath(path: string): string | null {
  const dot = path.lastIndexOf(".");
  const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  return GRAMMARS[ext] ?? null;
}

export function countErrorNodes(source: string, language: Parser.Language): number {
  const parser = new Parser();
  parser.setLanguage(language);
  const tree = parser.parse(source);
  let count = 0;
  const stack: Parser.SyntaxNode[] = [tree.rootNode];
  let node = stack.pop();
  while (node !== undefined) {
    if (node.type === "ERROR" || node.isMissing) count += 1;
    for (const child of node.children) stack.push(child);
    node = stack.pop();
  }
  tree.delete();
  parser.delete();
  return count;
}

export async function loadGrammar(wasmFile: string): Promise<Parser.Language> {
  await ensureInit();
  let language = languageCache.get(wasmFile);
  if (!language) {
    language = await Parser.Language.load(await wasmBytes(wasmFile));
    languageCache.set(wasmFile, language);
  }
  return language;
}

export async function loadLanguage(argsPath: string): Promise<{ wasmFile: string; language: Parser.Language } | null> {
  const wasmFile = grammarForPath(argsPath);
  if (wasmFile === null) return null;
  return { wasmFile, language: await loadGrammar(wasmFile) };
}

export async function astBreaksSyntax(argsPath: string, before: string, after: string): Promise<string | null> {
  const loaded = await loadLanguage(argsPath);
  if (loaded === null) return null;
  const beforeCount = countErrorNodes(before, loaded.language);
  const afterCount = countErrorNodes(after, loaded.language);
  if (afterCount > beforeCount) return `edit would break the syntax of ${argsPath}`;
  return null;
}
