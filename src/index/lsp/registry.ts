import type { LspServerConfig } from "../../config/code-graph-config.ts";

export interface LspLanguage {
  readonly ext: string;
  readonly languageId: string;
}

export interface LspServerRow {
  readonly name: string;
  readonly program: string;
  readonly args: readonly string[];
  readonly languages: readonly LspLanguage[];
  readonly priority: number;
  readonly tested: boolean;
}

export const LSP_SERVER_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const TS_LANGUAGES: readonly LspLanguage[] = [
  { ext: "ts", languageId: "typescript" },
  { ext: "tsx", languageId: "typescriptreact" },
  { ext: "mts", languageId: "typescript" },
  { ext: "cts", languageId: "typescript" },
  { ext: "js", languageId: "javascript" },
  { ext: "jsx", languageId: "javascriptreact" },
  { ext: "mjs", languageId: "javascript" },
  { ext: "cjs", languageId: "javascript" },
];

const PY_LANGUAGES: readonly LspLanguage[] = [
  { ext: "py", languageId: "python" },
  { ext: "pyi", languageId: "python" },
];

export const LSP_SERVERS: readonly LspServerRow[] = Object.freeze([
  { name: "tsgo", program: "tsgo", args: ["--lsp", "--stdio"], languages: TS_LANGUAGES, priority: 5, tested: true },
  { name: "typescript", program: "tsc", args: ["--lsp", "--stdio"], languages: TS_LANGUAGES, priority: 5, tested: true },
  { name: "typescript-language-server", program: "typescript-language-server", args: ["--stdio"], languages: TS_LANGUAGES, priority: 6, tested: true },
  { name: "pyright", program: "pyright-langserver", args: ["--stdio"], languages: PY_LANGUAGES, priority: 5, tested: true },
  { name: "gopls", program: "gopls", args: [], languages: [{ ext: "go", languageId: "go" }], priority: 5, tested: false },
  { name: "rust-analyzer", program: "rust-analyzer", args: [], languages: [{ ext: "rs", languageId: "rust" }], priority: 5, tested: false },
  {
    name: "clangd",
    program: "clangd",
    args: ["--background-index"],
    languages: [
      { ext: "c", languageId: "c" },
      { ext: "h", languageId: "c" },
      { ext: "cc", languageId: "cpp" },
      { ext: "cpp", languageId: "cpp" },
      { ext: "cxx", languageId: "cpp" },
      { ext: "hh", languageId: "cpp" },
      { ext: "hpp", languageId: "cpp" },
      { ext: "hxx", languageId: "cpp" },
    ],
    priority: 5,
    tested: false,
  },
  { name: "jdtls", program: "jdtls", args: [], languages: [{ ext: "java", languageId: "java" }], priority: 5, tested: false },
  {
    name: "kotlin-language-server",
    program: "kotlin-language-server",
    args: [],
    languages: [
      { ext: "kt", languageId: "kotlin" },
      { ext: "kts", languageId: "kotlin" },
    ],
    priority: 5,
    tested: false,
  },
  { name: "csharp-ls", program: "csharp-ls", args: [], languages: [{ ext: "cs", languageId: "csharp" }], priority: 5, tested: false },
  { name: "ruby-lsp", program: "ruby-lsp", args: [], languages: [{ ext: "rb", languageId: "ruby" }], priority: 5, tested: false },
  { name: "phpactor", program: "phpactor", args: ["language-server"], languages: [{ ext: "php", languageId: "php" }], priority: 5, tested: false },
  { name: "lua-language-server", program: "lua-language-server", args: [], languages: [{ ext: "lua", languageId: "lua" }], priority: 5, tested: false },
  { name: "sourcekit-lsp", program: "sourcekit-lsp", args: [], languages: [{ ext: "swift", languageId: "swift" }], priority: 5, tested: false },
  {
    name: "haskell-language-server-wrapper",
    program: "haskell-language-server-wrapper",
    args: ["--lsp"],
    languages: [
      { ext: "hs", languageId: "haskell" },
      { ext: "lhs", languageId: "haskell" },
    ],
    priority: 5,
    tested: false,
  },
  {
    name: "elixir-ls",
    program: "elixir-ls",
    args: [],
    languages: [
      { ext: "ex", languageId: "elixir" },
      { ext: "exs", languageId: "elixir" },
    ],
    priority: 5,
    tested: false,
  },
  {
    name: "ocamllsp",
    program: "ocamllsp",
    args: [],
    languages: [
      { ext: "ml", languageId: "ocaml" },
      { ext: "mli", languageId: "ocaml" },
    ],
    priority: 5,
    tested: false,
  },
  { name: "zls", program: "zls", args: [], languages: [{ ext: "zig", languageId: "zig" }], priority: 5, tested: false },
]);

export interface LspConfigLike {
  enabled?: boolean;
  servers?: Readonly<Record<string, LspServerConfig>>;
}

export type LspConfigInput = LspConfigLike | { lsp?: LspConfigLike };

export function isValidServerName(name: string): boolean {
  return LSP_SERVER_NAME.test(name);
}

export function serverRow(name: string): LspServerRow | undefined {
  return LSP_SERVERS.find((row) => row.name === name);
}

export function normalizeExtension(ext: string): string {
  return ext.trim().toLowerCase().replace(/^\./, "");
}

export function rowsForExtension(ext: string): LspServerRow[] {
  const wanted = normalizeExtension(ext);
  return LSP_SERVERS.filter((row) => row.languages.some((lang) => lang.ext === wanted));
}

export function lspConfigSection(config: LspConfigInput | undefined): LspConfigLike {
  if (config === undefined || config === null || typeof config !== "object") return {};
  if (Object.hasOwn(config, "lsp")) {
    const section = (config as { lsp?: LspConfigLike }).lsp;
    return section ?? {};
  }
  return config as LspConfigLike;
}

export function serverConfigOf(config: LspConfigInput | undefined, name: string): LspServerConfig | undefined {
  const servers = lspConfigSection(config).servers;
  if (servers === undefined || !Object.hasOwn(servers, name)) return undefined;
  return servers[name];
}

export function isRowEnabled(row: LspServerRow, config: LspConfigInput | undefined): boolean {
  const section = lspConfigSection(config);
  if (section.enabled === false) return false;
  const server = serverConfigOf(config, row.name);
  if (server?.enabled === false) return false;
  if (row.tested) return true;
  return server?.enabled === true || (Array.isArray(server?.command) && server.command.length > 0);
}
