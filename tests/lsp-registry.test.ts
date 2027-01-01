import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { LSP_SERVERS, serverRow } from "../src/index/lsp/registry.ts";
import { chooseServer, listServers, packageVersion, resolveServer } from "../src/index/lsp/resolve.ts";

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

describe("resolveServer", () => {
  test("finds a PATH program and keeps its arguments", () => {
    const { root, bin } = scratch();
    const exe = pathStub(bin, "tsgo");
    const r = resolveServer(serverRow("tsgo")!, { projectRoot: root, env: { PATH: bin } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.file).toBe(exe);
      expect(r.program).toBe(exe);
      expect(r.args).toEqual(["--lsp", "--stdio"]);
    }
  });

  test("a program found only in the project's node_modules/.bin is not used", () => {
    const { root, bin } = scratch();
    const projectBin = join(root, "node_modules", ".bin");
    mkdirSync(projectBin, { recursive: true });
    pathStub(projectBin, "tsgo");
    pathStub(bin, "typescript-language-server");
    const env = { PATH: [projectBin, bin].join(delimiter) };
    const direct = resolveServer(serverRow("tsgo")!, { projectRoot: root, env });
    expect(direct.ok).toBe(false);
    const chosen = chooseServer("ts", {}, { projectRoot: root, env });
    expect(chosen?.row.name).toBe("typescript-language-server");
  });

  test("absolute command outside the project resolves and keeps user arguments", () => {
    const { base, root } = scratch();
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    const prog = join(outside, "my-server");
    writeFileSync(prog, "stub");
    const r = resolveServer(serverRow("gopls")!, {
      projectRoot: root,
      env: {},
      command: [prog, "--custom", "1"],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.file).toBe(prog);
      expect(r.program).toBe(prog);
      expect(r.args).toEqual(["--custom", "1"]);
    }
  });

  test("a js command runs with the current node like a shim", () => {
    const { base, root } = scratch();
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    const script = join(outside, "server.mjs");
    writeFileSync(script, "// server\n");
    const r = resolveServer(serverRow("pyright")!, {
      projectRoot: root,
      env: {},
      command: [script, "--stdio"],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.file).toBe(process.execPath);
      expect(r.program).toBe(script);
      expect(r.args).toEqual([script, "--stdio"]);
    }
  });

  test("refuses a relative or missing or non-file command", () => {
    const { base, root } = scratch();
    const row = serverRow("gopls")!;
    const relative = resolveServer(row, { projectRoot: root, env: {}, command: ["bin/gopls"] });
    expect(relative.ok).toBe(false);
    const missing = resolveServer(row, { projectRoot: root, env: {}, command: [join(base, "no-such-server")] });
    expect(missing.ok).toBe(false);
    const dir = resolveServer(row, { projectRoot: root, env: {}, command: [base] });
    expect(dir.ok).toBe(false);
  });

  test("refuses a command inside the project root", () => {
    const { root } = scratch();
    const inside = join(root, "server.js");
    writeFileSync(inside, "// server\n");
    const r = resolveServer(serverRow("gopls")!, { projectRoot: root, env: {}, command: [inside] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("inside the project");
  });

  test("refuses a link outside the project that points into it", () => {
    const { base, root } = scratch();
    const inner = join(root, "tools");
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(inner, "server.js"), "// server\n");
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    const link = join(outside, "linked-tools");
    symlinkSync(inner, link, process.platform === "win32" ? "junction" : "dir");
    const r = resolveServer(serverRow("gopls")!, {
      projectRoot: root,
      env: {},
      command: [join(link, "server.js")],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("inside the project");
  });

  test("a globally installed program whose package is linked into the project is not used", () => {
    const { base, root, bin } = scratch();
    installNodePackage(base, bin, "pyright-langserver", { version: "1.0.0" });
    const env = { PATH: [bin, process.env.PATH ?? ""].join(delimiter), PATHEXT: ".EXE;.CMD" };
    expect(resolveServer(serverRow("pyright")!, { projectRoot: root, env }).ok).toBe(true);
    const pkg = join(base, "pkg-pyright-langserver");
    const inner = join(root, "pkg");
    renameSync(pkg, inner);
    symlinkSync(inner, pkg, process.platform === "win32" ? "junction" : "dir");
    const r = resolveServer(serverRow("pyright")!, { projectRoot: root, env });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("into the project");
  });

  test("refuses a batch command with a plain reason", () => {
    const { base, root } = scratch();
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    const bat = join(outside, "server.cmd");
    writeFileSync(bat, "echo server\r\n");
    const r = resolveServer(serverRow("gopls")!, { projectRoot: root, env: {}, command: [bat] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("batch file");
  });

  test("reads the version from the nearest package.json and never runs tsc", () => {
    const { base, root, bin } = scratch();
    const marker = join(base, "ran-marker");
    installNodePackage(base, bin, "tsc", { version: "5.9.3", marker });
    const r = resolveServer(serverRow("typescript")!, { projectRoot: root, env: { PATH: bin } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("TypeScript 7");
    expect(existsSync(marker)).toBe(false);
  });

  test("accepts TypeScript 7 and refuses an unknown tsc version", () => {
    const v7 = scratch();
    installNodePackage(v7.base, v7.bin, "tsc", { version: "7.0.2" });
    const ok = resolveServer(serverRow("typescript")!, { projectRoot: v7.root, env: { PATH: v7.bin } });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.version).toBe("7.0.2");
      const expectedArgs = process.platform === "win32" ? [ok.program, "--lsp", "--stdio"] : ["--lsp", "--stdio"];
      expect(ok.args).toEqual(expectedArgs);
    }
    const unknown = scratch();
    installNodePackage(unknown.base, unknown.bin, "tsc", {});
    const refused = resolveServer(serverRow("typescript")!, { projectRoot: unknown.root, env: { PATH: unknown.bin } });
    expect(refused.ok).toBe(false);
  });

  test("package version stops at the nearest package.json", () => {
    const { base } = scratch();
    mkdirSync(join(base, "inner", "pkg", "bin"), { recursive: true });
    writeFileSync(join(base, "package.json"), JSON.stringify({ name: "outer", version: "9.9.9" }));
    writeFileSync(join(base, "inner", "pkg", "package.json"), JSON.stringify({ name: "inner" }));
    const script = join(base, "inner", "pkg", "bin", "tool.js");
    writeFileSync(script, "// tool\n");
    expect(packageVersion(script)).toBeUndefined();
  });
});

describe("chooseServer", () => {
  test("lower priority number wins", () => {
    const { root, bin } = scratch();
    pathStub(bin, "typescript-language-server");
    pathStub(bin, "tsgo");
    const chosen = chooseServer("ts", {}, { projectRoot: root, env: { PATH: bin } });
    expect(chosen?.row.name).toBe("tsgo");
    expect(chosen?.server.ok).toBe(true);
  });

  test("typescript version 7 beats the priority 6 server, and is skipped when too old", () => {
    const v7 = scratch();
    pathStub(v7.bin, "typescript-language-server");
    installNodePackage(v7.base, v7.bin, "tsc", { version: "7.1.0" });
    const chosen = chooseServer("tsx", {}, { projectRoot: v7.root, env: { PATH: v7.bin } });
    expect(chosen?.row.name).toBe("typescript");

    const v5 = scratch();
    pathStub(v5.bin, "typescript-language-server");
    installNodePackage(v5.base, v5.bin, "tsc", { version: "5.9.3" });
    const fallbackTs = chooseServer("jsx", {}, { projectRoot: v5.root, env: { PATH: v5.bin } });
    expect(fallbackTs?.row.name).toBe("typescript-language-server");
  });

  test("returns null when no enabled row resolves and accepts a dotted extension", () => {
    const { root, bin } = scratch();
    pathStub(bin, "pyright-langserver");
    expect(chooseServer("py", {}, { projectRoot: root, env: { PATH: bin } })?.row.name).toBe("pyright");
    expect(chooseServer("pyi", {}, { projectRoot: root, env: { PATH: bin } })?.row.name).toBe("pyright");
    expect(chooseServer("rb", {}, { projectRoot: root, env: { PATH: bin } })).toBeNull();
  });

  test("an untested row is ignored until enabled or given a command", () => {
    const { base, root, bin } = scratch();
    pathStub(bin, "gopls");
    const ctx = { projectRoot: root, env: { PATH: bin } };
    expect(chooseServer("go", {}, ctx)).toBeNull();
    expect(chooseServer("go", { servers: { gopls: { enabled: false } } }, ctx)).toBeNull();
    expect(chooseServer("go", { servers: { gopls: { enabled: true } } }, ctx)?.row.name).toBe("gopls");
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    const custom = join(outside, "gopls");
    writeFileSync(custom, "stub");
    expect(chooseServer("go", { servers: { gopls: { command: [custom] } } }, { projectRoot: root, env: {} })?.row.name).toBe("gopls");
  });

  test("a disabled language server setting wins", () => {
    const { root, bin } = scratch();
    pathStub(bin, "tsgo");
    const ctx = { projectRoot: root, env: { PATH: bin } };
    expect(chooseServer("ts", { enabled: false }, ctx)).toBeNull();
    expect(chooseServer("ts", { lsp: { enabled: false } }, ctx)).toBeNull();
    expect(chooseServer("ts", { servers: { tsgo: { enabled: false } } }, ctx)).toBeNull();
  });
});

describe("listServers", () => {
  test("lists every row as found, missing or disabled with its tested flag", () => {
    const { root, bin } = scratch();
    pathStub(bin, "pyright-langserver");
    const rows = listServers({}, { projectRoot: root, env: { PATH: bin } });
    expect(rows.length).toBe(LSP_SERVERS.length);
    const byName = new Map(rows.map((r) => [r.name, r]));
    expect(byName.get("pyright")).toMatchObject({ tested: true, status: "found" });
    expect(byName.get("tsgo")).toMatchObject({ tested: true, status: "missing" });
    expect(byName.get("gopls")).toMatchObject({ tested: false, status: "disabled" });
  });

  test("untested enabled row resolves or is missing, and global off disables all", () => {
    const { root, bin } = scratch();
    pathStub(bin, "gopls");
    const enabled = listServers({ servers: { gopls: { enabled: true } } }, { projectRoot: root, env: { PATH: bin } });
    expect(enabled.find((r) => r.name === "gopls")).toMatchObject({ tested: false, status: "found" });
    const all = listServers({ enabled: false }, { projectRoot: root, env: { PATH: bin } });
    expect(all.every((r) => r.status === "disabled")).toBe(true);
  });
});
