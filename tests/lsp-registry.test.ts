import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { LSP_SERVERS, serverRow } from "../src/index/lsp/registry.ts";

const EXE = process.platform === "win32" ? ".EXE" : "";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { base: string; root: string; bin: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-lsp-registry-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  return { base, root, bin };
}

function pathStub(bin: string, name: string, content = "stub"): string {
  const p = join(bin, `${name}${EXE}`);
  writeFileSync(p, content);
  return p;
}

function installNodePackage(base: string, bin: string, name: string, opts: { version?: string; marker?: string } = {}): string {
  const pkg = join(base, `pkg-${name}`);
  mkdirSync(join(pkg, "bin"), { recursive: true });
  if (opts.version !== undefined) {
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version: opts.version }));
  }
  const script = join(pkg, "bin", `${name}.js`);
  const body =
    opts.marker === undefined
      ? "// stub\n"
      : `require("node:fs").writeFileSync(${JSON.stringify(opts.marker)}, "ran");\n`;
  writeFileSync(script, body);
  if (process.platform === "win32") {
    const cmd = join(bin, `${name}.CMD`);
    writeFileSync(cmd, `@"%~dp0..\\pkg-${name}\\bin\\${name}.js" %*\r\n`);
    return cmd;
  }
  const stub = join(bin, name);
  symlinkSync(script, stub);
  return stub;
}

describe("language server registry", () => {
  test("names follow the server-name rule and tested rows are only TypeScript and Python", () => {
    const tested = LSP_SERVERS.filter((r) => r.tested).map((r) => r.name);
    expect(tested.sort()).toEqual(["pyright", "tsgo", "typescript", "typescript-language-server"]);
    for (const row of LSP_SERVERS) {
      expect(row.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    }
  });

  test("tested rows carry the documented program, arguments, priority and language ids", () => {
    expect(serverRow("tsgo")).toMatchObject({ program: "tsgo", args: ["--lsp", "--stdio"], priority: 5, tested: true });
    expect(serverRow("typescript")).toMatchObject({ program: "tsc", args: ["--lsp", "--stdio"], priority: 5, tested: true });
    expect(serverRow("typescript-language-server")).toMatchObject({ program: "typescript-language-server", args: ["--stdio"], priority: 6, tested: true });
    expect(serverRow("pyright")).toMatchObject({ program: "pyright-langserver", args: ["--stdio"], priority: 5, tested: true });
    const ts = new Map(serverRow("tsgo")!.languages.map((l) => [l.ext, l.languageId]));
    expect(Object.fromEntries(ts)).toEqual({
      ts: "typescript",
      tsx: "typescriptreact",
      mts: "typescript",
      cts: "typescript",
      js: "javascript",
      jsx: "javascriptreact",
      mjs: "javascript",
      cjs: "javascript",
    });
    const py = new Map(serverRow("pyright")!.languages.map((l) => [l.ext, l.languageId]));
    expect(Object.fromEntries(py)).toEqual({ py: "python", pyi: "python" });
  });

  test("untested rows are present and marked untested", () => {
    const expected: Array<[string, string[]]> = [
      ["gopls", []],
      ["rust-analyzer", []],
      ["clangd", ["--background-index"]],
      ["jdtls", []],
      ["kotlin-language-server", []],
      ["csharp-ls", []],
      ["ruby-lsp", []],
      ["phpactor", ["language-server"]],
      ["lua-language-server", []],
      ["sourcekit-lsp", []],
      ["haskell-language-server-wrapper", ["--lsp"]],
      ["elixir-ls", []],
      ["ocamllsp", []],
      ["zls", []],
    ];
    for (const [name, args] of expected) {
      const row = serverRow(name);
      expect(row?.tested).toBe(false);
      expect(row?.args).toEqual(args);
    }
  });
});

