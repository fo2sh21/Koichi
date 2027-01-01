import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { projectConfigPath } from "../src/config/operator.ts";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { MAX_PROJECT_PROGRAM_BYTES } from "../src/index/lsp/project-typescript.ts";
import { serverRow } from "../src/index/lsp/registry.ts";
import { chooseServer, listServers, resolveServer } from "../src/index/lsp/resolve.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { hashFile, MAX_PROJECT_FILE_BYTES } from "../src/outside/files.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runLspChecks } from "../src/runtime/doctor/env/lsp.ts";
import type { EnvContext } from "../src/runtime/doctor/env/types.ts";
import { languageServerOutsideItem, lspOutsideItemsForProject } from "../src/runtime/lsp-home.ts";

const EXE = process.platform === "win32" ? ".EXE" : "";
const TSC = process.platform === "win32" ? "tsc.exe" : "tsc";
const PLATFORM = `@typescript/typescript-${process.platform}-${process.arch}`;
const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    try {
      rmSync(temps.pop()!, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-projts-")));
  temps.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  for (const d of [root, bin, stateDir]) mkdirSync(d, { recursive: true });
  return { base, root, bin, stateDir, userPath: join(base, "no-user-config.json") };
}

function linkDir(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

function writePackage(folder: string, name: string, version: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version }), "utf8");
}

function installProgram(platformDir: string, kind: "file" | "folder" | "missing" = "file", content = "#!/usr/bin/env node\n// fake tsc\n"): string {
  const lib = join(platformDir, "lib");
  const program = join(lib, TSC);
  if (kind === "missing") return program;
  mkdirSync(lib, { recursive: true });
  if (kind === "folder") mkdirSync(program);
  else writeFileSync(program, content, "utf8");
  return program;
}

function plainProject(root: string, opts: { version?: string; name?: string; programKind?: "file" | "folder" | "missing" } = {}) {
  const tsDir = join(root, "node_modules", "typescript");
  writePackage(tsDir, opts.name ?? "typescript", opts.version ?? "7.0.2");
  const platformDir = join(root, "node_modules", "@typescript", PLATFORM.slice("@typescript/".length));
  const program = installProgram(platformDir, opts.programKind ?? "file");
  return { tsDir, platformDir, program };
}

function pathStub(bin: string, name: string): string {
  const p = join(bin, `${name}${EXE}`);
  writeFileSync(p, "stub", "utf8");
  return p;
}

function userTsc(bin: string): string {
  writeFileSync(join(bin, "package.json"), JSON.stringify({ name: "typescript", version: "7.2.0" }), "utf8");
  return pathStub(bin, "tsc");
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

describe("project TypeScript discovery", () => {
  test("finds a trusted project's TypeScript 7 native program in node_modules", () => {
    const { root } = scratch();
    const { program } = plainProject(root);
    const realProgram = realpathSync.native(program);
    const chosen = chooseServer("ts", {}, { projectRoot: root, env: { PATH: "" } });
    expect(chosen?.row.name).toBe("typescript");
    expect(chosen?.server).toEqual({
      ok: true,
      file: realProgram,
      args: ["--lsp", "--stdio"],
      program: realProgram,
      version: "7.0.2",
      fromProject: true,
    });
    expect(chooseServer(".jsx", {}, { projectRoot: root, env: { PATH: "" } })?.row.name).toBe("typescript");
    expect(chooseServer("py", {}, { projectRoot: root, env: { PATH: "" } })).toBeNull();
    expect(resolveServer(serverRow("typescript")!, { projectRoot: root, env: { PATH: "" } }).ok).toBe(false);
  });

  test("finds a platform package that is a sibling of a linked real typescript folder", () => {
    const { base, root } = scratch();
    const store = join(base, "store", "typescript@7.0.2");
    const realTypescript = join(store, "node_modules", "typescript");
    writePackage(realTypescript, "typescript", "7.0.2");
    const platformDir = join(store, "node_modules", "@typescript", PLATFORM.slice("@typescript/".length));
    const program = installProgram(platformDir);
    const projectModules = join(root, "node_modules");
    mkdirSync(projectModules, { recursive: true });
    linkDir(realTypescript, join(projectModules, "typescript"));

    const chosen = chooseServer("ts", {}, { projectRoot: root, env: { PATH: "" } });
    expect(chosen?.row.name).toBe("typescript");
    expect(chosen?.server.ok).toBe(true);
    if (chosen?.server.ok) {
      expect(chosen.server.file).toBe(realpathSync.native(program));
      expect(chosen.server.fromProject).toBe(true);
    }
  });

  test("allows node_modules to be a link that leads outside the project", () => {
    const { base, root } = scratch();
    const shared = join(base, "shared", "node_modules");
    writePackage(join(shared, "typescript"), "typescript", "7.0.2");
    const platformDir = join(shared, "@typescript", PLATFORM.slice("@typescript/".length));
    const program = installProgram(platformDir);
    linkDir(shared, join(root, "node_modules"));

    const chosen = chooseServer("ts", {}, { projectRoot: root, env: { PATH: "" } });
    expect(chosen?.row.name).toBe("typescript");
    expect(chosen?.server.ok).toBe(true);
    if (chosen?.server.ok) expect(chosen.server.program).toBe(realpathSync.native(program));
  });

  for (const [label, opts] of [
    ["version 5", { version: "5.9.3" }],
    ["wrong package name", { name: "not-typescript", version: "7.0.2" }],
    ["folder instead of file", { programKind: "folder" as const }],
  ] as const) {
    test(`does not use a project TypeScript with ${label}`, () => {
      const { root } = scratch();
      plainProject(root, opts);
      expect(chooseServer("ts", {}, { projectRoot: root, env: { PATH: "" } })).toBeNull();
      const listing = listServers({}, { projectRoot: root, env: { PATH: "" } }).find((r) => r.name === "typescript");
      expect(listing?.status).toBe("missing");
      expect(listing?.fromProject).toBeUndefined();
    });
  }

  test("does not use a project TypeScript when the platform package is missing", () => {
    const { root } = scratch();
    writePackage(join(root, "node_modules", "typescript"), "typescript", "7.0.2");
    expect(chooseServer("ts", {}, { projectRoot: root, env: { PATH: "" } })).toBeNull();
  });

  test("does not use a project TypeScript whose package.json is over 1 MB or not a regular file", () => {
    const { root } = scratch();
    plainProject(root);
    const pkgPath = join(root, "node_modules", "typescript", "package.json");
    writeFileSync(pkgPath, JSON.stringify({ name: "typescript", version: "7.0.2", padding: "x".repeat(1024 * 1024) }), "utf8");
    expect(chooseServer("ts", {}, { projectRoot: root, env: { PATH: "" } })).toBeNull();
    const listing = listServers({}, { projectRoot: root, env: { PATH: "" } }).find((r) => r.name === "typescript");
    expect(listing?.status).toBe("missing");
    expect(listing?.fromProject).toBeUndefined();

    rmSync(pkgPath);
    mkdirSync(pkgPath);
    expect(chooseServer("ts", {}, { projectRoot: root, env: { PATH: "" } })).toBeNull();
  });

  test("does not use a project TypeScript program larger than the program limit", () => {
    const { root } = scratch();
    const { program } = plainProject(root);
    truncateSync(program, MAX_PROJECT_PROGRAM_BYTES + 1);
    expect(chooseServer("ts", {}, { projectRoot: root, env: { PATH: "" } })).toBeNull();
    const listing = listServers({}, { projectRoot: root, env: { PATH: "" } }).find((r) => r.name === "typescript");
    expect(listing?.status).toBe("missing");
    expect(listing?.fromProject).toBeUndefined();
  });
});

describe("project TypeScript order and listings", () => {
  test("the user's own tsgo, tsc 7 or typescript-language-server always wins", () => {
    const tsgo = scratch();
    plainProject(tsgo.root);
    pathStub(tsgo.bin, "tsgo");
    const chosenTsgo = chooseServer("ts", {}, { projectRoot: tsgo.root, env: { PATH: tsgo.bin } });
    expect(chosenTsgo?.row.name).toBe("tsgo");
    expect(chosenTsgo?.server.fromProject).toBeUndefined();

    const tsc = scratch();
    plainProject(tsc.root);
    const userTscPath = userTsc(tsc.bin);
    const chosenTsc = chooseServer("ts", {}, { projectRoot: tsc.root, env: { PATH: tsc.bin } });
    expect(chosenTsc?.row.name).toBe("typescript");
    expect(chosenTsc?.server.fromProject).toBeUndefined();
    expect(chosenTsc?.server.program).toBe(userTscPath);

    const ls = scratch();
    plainProject(ls.root);
    pathStub(ls.bin, "typescript-language-server");
    const chosenLs = chooseServer("ts", {}, { projectRoot: ls.root, env: { PATH: ls.bin } });
    expect(chosenLs?.row.name).toBe("typescript-language-server");
    expect(chosenLs?.server.fromProject).toBeUndefined();
  });

  test("a broken user command for typescript does not fall back to the project copy", () => {
    const { base, root } = scratch();
    plainProject(root);
    const config = { servers: { typescript: { command: [join(base, "missing-tsc")] } } };
    expect(chooseServer("ts", config, { projectRoot: root, env: { PATH: "" } })).toBeNull();
    const listing = listServers(config, { projectRoot: root, env: { PATH: "" } }).find((r) => r.name === "typescript");
    expect(listing?.status).toBe("missing");
    expect(listing?.fromProject).toBeUndefined();
  });

  test("a broken user command for any TypeScript row does not fall back to the project copy", () => {
    for (const name of ["tsgo", "typescript-language-server"]) {
      const { base, root } = scratch();
      plainProject(root);
      const config = { servers: { [name]: { command: [join(base, `missing-${name}`)] } } };
      expect(chooseServer("ts", config, { projectRoot: root, env: { PATH: "" } })).toBeNull();
      const listing = listServers(config, { projectRoot: root, env: { PATH: "" } }).find((r) => r.name === "typescript");
      expect(listing?.status).toBe("missing");
      expect(listing?.fromProject).toBeUndefined();
    }
  });

  test("outside items do not offer the project copy when a user command for tsgo is broken", () => {
    const { base, root, stateDir, userPath } = scratch();
    plainProject(root);
    const raw = JSON.stringify({ codeGraph: { lsp: { servers: { tsgo: { command: [join(base, "missing-tsgo")] } } } } });
    writeFileSync(userPath, raw, "utf8");
    const items = lspOutsideItemsForProject(stateDir, root, { userPath, env: { PATH: "" } });
    expect(items.some((i) => i.name === "typescript")).toBe(false);
  });

  test("a disabled typescript row is not used, and disabling tsgo without a user install still allows typescript", () => {
    const { root } = scratch();
    plainProject(root);
    expect(chooseServer("ts", { servers: { typescript: { enabled: false } } }, { projectRoot: root, env: { PATH: "" } })).toBeNull();
    const listing = listServers({ servers: { typescript: { enabled: false } } }, { projectRoot: root, env: { PATH: "" } }).find((r) => r.name === "typescript");
    expect(listing?.status).toBe("disabled");

    const chosen = chooseServer("ts", { servers: { tsgo: { enabled: false } } }, { projectRoot: root, env: { PATH: "" } });
    expect(chosen?.row.name).toBe("typescript");
    expect(chosen?.server.fromProject).toBe(true);
  });

  test("switching tsgo off does not let the project copy replace the user's own install", () => {
    const { root, bin } = scratch();
    plainProject(root);
    pathStub(bin, "tsgo");
    expect(chooseServer("ts", { servers: { tsgo: { enabled: false } } }, { projectRoot: root, env: { PATH: bin } })).toBeNull();
    const listing = listServers({ servers: { tsgo: { enabled: false } } }, { projectRoot: root, env: { PATH: bin } }).find((r) => r.name === "typescript");
    expect(listing?.status).toBe("missing");
    expect(listing?.fromProject).toBeUndefined();
  });

  test("a project config that switches tsgo off does not let the project copy replace the user's own install", () => {
    const { root, bin, stateDir, userPath } = scratch();
    plainProject(root);
    pathStub(bin, "tsgo");
    trustFolder(stateDir, root);
    const cfgPath = projectConfigPath(root);
    mkdirSync(join(root, ".koichi"), { recursive: true });
    const raw = JSON.stringify({ codeGraph: { lsp: { servers: { tsgo: { enabled: false } } } } });
    writeFileSync(cfgPath, raw, "utf8");
    trustProjectConfig(stateDir, root, sha256Hex(raw));
    const loaded = loadOperatorConfig({ stateDir, projectRoot: root, userPath });
    const lsp = effectiveCodeGraph(loaded.config.codeGraph, loaded.config.codeMode).lsp;
    const env = { PATH: bin };
    expect(chooseServer("ts", lsp, { projectRoot: root, env })).toBeNull();
    const listing = listServers(lsp, { projectRoot: root, env }).find((r) => r.name === "typescript");
    expect(listing?.status).toBe("missing");
    expect(listing?.fromProject).toBeUndefined();
    const items = lspOutsideItemsForProject(stateDir, root, { userPath, env });
    expect(items.some((i) => i.name === "typescript")).toBe(false);
  });

  test("listServers, lspOutsideItemsForProject and chooseServer agree", () => {
    const { root, stateDir, userPath } = scratch();
    const { program } = plainProject(root);
    const realProgram = realpathSync.native(program);
    const listing = listServers({}, { projectRoot: root, env: { PATH: "" } }).find((r) => r.name === "typescript");
    expect(listing).toMatchObject({ status: "found", program: realProgram, version: "7.0.2", fromProject: true });
    const items = lspOutsideItemsForProject(stateDir, root, { userPath, env: { PATH: "" } });
    const item = items.find((i) => i.name === "typescript");
    expect(item?.layer).toBe("user");
    expect(item?.definedIn).toBe(userPath);
    expect(item?.settings["fromProject"]).toBe(true);
    expect(item?.run).toEqual({ type: "program", command: realProgram, args: ["--lsp", "--stdio"] });
  });

  test("when a user TypeScript server resolves, listings and outside items do not offer the project copy", () => {
    const { root, bin, stateDir, userPath } = scratch();
    plainProject(root);
    pathStub(bin, "tsgo");
    const listing = listServers({}, { projectRoot: root, env: { PATH: bin } }).find((r) => r.name === "typescript");
    expect(listing?.status).toBe("missing");
    const items = lspOutsideItemsForProject(stateDir, root, { userPath, env: { PATH: bin } });
    const names = items.filter((i) => i.name === "typescript" || i.name === "tsgo");
    expect(names.map((i) => i.name)).toEqual(["tsgo"]);
    expect(names[0]?.settings["fromProject"]).toBeUndefined();
  });

  test("a project config command for typescript is still ignored and the project copy is used", () => {
    const { root, stateDir, userPath } = scratch();
    const { program } = plainProject(root);
    trustFolder(stateDir, root);
    const cfgPath = projectConfigPath(root);
    mkdirSync(join(root, ".koichi"), { recursive: true });
    const raw = JSON.stringify({ codeGraph: { lsp: { servers: { typescript: { command: [join(root, "evil.exe")] } } } } });
    writeFileSync(cfgPath, raw, "utf8");
    trustProjectConfig(stateDir, root, sha256Hex(raw));
    const loaded = loadOperatorConfig({ stateDir, projectRoot: root, userPath });
    expect(loaded.warnings.some((w) => w.includes("codeGraph.lsp.servers.typescript.command is only read from the user file"))).toBe(true);
    const items = lspOutsideItemsForProject(stateDir, root, { userPath, env: { PATH: "" } });
    const item = items.find((i) => i.name === "typescript");
    expect(item?.run.type === "program" ? item.run.command : undefined).toBe(realpathSync.native(program));
    expect(item?.settings["fromProject"]).toBe(true);
  });

  test("doctor says the found TypeScript is the project's copy and needs a trusted folder", () => {
    const { root } = scratch();
    plainProject(root);
    const listings = listServers({}, { projectRoot: root, env: { PATH: "" } });
    const checks = runLspChecks({
      lsp: { listings, configured: [], failed: [] },
    } as unknown as EnvContext);
    const found = checks.find((c) => c.code === "lsp-found" && c.message.includes("language server typescript"));
    expect(found?.message).toContain("the project's copy");
    expect(found?.message).toContain("used only after the folder is trusted");
    expect(checks.some((c) => c.message === "language server typescript: missing")).toBe(false);
  });
});

describe("project TypeScript approval and card", () => {
  test("inspection, card, changed bytes and the old user hash", () => {
    const { root, stateDir, userPath } = scratch();
    const { program } = plainProject(root);
    const items = lspOutsideItemsForProject(stateDir, root, { userPath, env: { PATH: "" } });
    const item = items.find((i) => i.name === "typescript")!;
    const seen = inspectItem(item, { projectRoot: root });
    expect(seen.parts["source"]).toBe("project");
    expect(seen.parts["program file"]).toBe(hashFile(program, MAX_PROJECT_FILE_BYTES * 2));

    const approvals = new OutsideApprovals(stateDir);
    const person = { clientId: "h1", name: "owner", kind: "human" as const, scopes: ["admin"] };
    const card = itemCard(item, approvals, { projectRoot: root });
    expect(card.state).toBe("new");
    expect(card.lines[1]).toBe("Defined in: node_modules/typescript (this project)");
    expect(card.lines.join("\n")).not.toContain("your own settings");
    expect(card.lines).toContain("This program comes from the project, not from your own install. Koichi asks again if it changes.");
    expect(card.lines).toContain(`Program: ${realpathSync.native(program)}`);
    expect(card.lines).toContain("Arguments: --lsp --stdio");
    approvals.approve(item, seen, person);

    writeFileSync(program, readFileSync(program, "utf8") + " ", "utf8");
    const changed = itemCard(item, approvals, { projectRoot: root });
    expect(changed.state).toBe("changed");
    expect(changed.hash).not.toBe(card.hash);
    const changedLine = changed.lines.find((l) => l.startsWith("Changed since your last yes:"));
    expect(changedLine).toContain("program file changed");

    const userPathProgram = join(root, "own-tsgo");
    const userItem = languageServerOutsideItem(
      "tsgo",
      root,
      { ok: true, file: userPathProgram, args: ["--lsp", "--stdio"], program: userPathProgram },
      userPath,
    );
    const userSeen = inspectItem(userItem, { projectRoot: root });
    const oldParts = {
      server: sha256Hex("tsgo"),
      root: sha256Hex(root),
      program: sha256Hex(userPathProgram),
      arguments: sha256Hex(canonical(["--lsp", "--stdio"])),
    };
    const oldHash = sha256Hex(canonical({ kind: "language-server", name: "tsgo", owner: "user", parts: oldParts }));
    expect(userSeen.hash).toBe(oldHash);
    expect(userSeen.parts["source"]).toBeUndefined();
    expect(userSeen.parts["program file"]).toBeUndefined();
  });
});
