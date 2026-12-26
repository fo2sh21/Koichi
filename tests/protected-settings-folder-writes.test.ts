import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { gateWriteTargets, programWriteTargets } from "../src/tools/run_cmd/write-programs.ts";
import { isProtectedSettingsFolderPath, isSelfConfigWritePath } from "../src/tools/path-policy.ts";

const STUBS = ["tar", "cp", "mv", "rm", "unzip", "robocopy", "xcopy", "rsync"];

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-protected-folder-")));
  const root = join(base, "proj");
  const bin = join(base, "bin");
  mkdirSync(join(root, ".cargo"), { recursive: true });
  mkdirSync(join(root, ".agents", "skills", "deploy"), { recursive: true });
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "evil.txt"), "evil\n");
  writeFileSync(join(root, "a.txt"), "a\n");
  const exe = process.platform === "win32" ? ".exe" : "";
  for (const name of STUBS) writeFileSync(join(bin, name + exe), "stub");
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  const registry = createRegistry([runCmdTool]);
  return {
    root,
    bin,
    registry,
    verdict(command: string) {
      const v = check("run_cmd", { command }, { mode: "build", projectRoot: root, registry } as never) as {
        verdict: string;
        effectiveEffectClass?: string;
      };
      return v.verdict === "deny" ? "deny" : v.effectiveEffectClass;
    },
    verdictOf(command: string) {
      return check("run_cmd", { command }, { mode: "build", projectRoot: root, registry } as never) as {
        verdict: string;
        effectiveEffectClass?: string;
      };
    },
    done() {
      process.env.PATH = saved;
    },
  };
}

describe("protected settings folders are write targets", () => {
  test("path policy protects exact folders, not ordinary or prefix-adjacent folders", () => {
    for (const p of [".cargo", ".agents", ".claude", ".github/workflows", ".vscode", ".bundle", ".m2", ".git", ".git/hooks", ".koichi"]) {
      expect([p, isProtectedSettingsFolderPath(p)]).toEqual([p, true]);
    }
    for (const p of [".github", "src", ".agents/notes.md", ".cargo-handoff", "my.cargo"]) {
      expect([p, isProtectedSettingsFolderPath(p)]).toEqual([p, false]);
    }
    expect(isSelfConfigWritePath(".agents/skills/deploy/SKILL.md")).toBe(true);
    expect(isSelfConfigWritePath(".agents/notes.md")).toBe(false);
  });

  test("folder destinations expose the folder target for copy, move, archive and PowerShell writes", () => {
    const cases: [string, string[], string[]][] = [
      ["tar", ["tar", "-xf", "archive.tar", "-C", ".cargo"], [".cargo"]],
      ["tar", ["tar", "-xf", "archive.tar", "-C", ".agents"], [".agents"]],
      ["cp", ["cp", "evil.txt", ".cargo"], [".cargo"]],
      ["cp", ["cp", "-t", ".cargo", "evil.txt"], [".cargo"]],
      ["unzip", ["unzip", "archive.zip", "-d", ".cargo"], [".cargo"]],
      ["robocopy", ["robocopy", "src", ".cargo", "config.toml"], [".cargo/config.toml", ".cargo"]],
      ["robocopy", ["robocopy", "src", ".agents"], [".agents"]],
      ["xcopy", ["xcopy", "evil.txt", ".cargo"], [".cargo", ".cargo/evil.txt"]],
      ["rsync", ["rsync", "-av", "src", ".cargo"], [".cargo", ".cargo/src"]],
      ["copy-item", ["Copy-Item", "-Path", "evil.txt", "-Destination", ".cargo"], [".cargo/evil.txt", ".cargo"]],
      ["move-item", ["Move-Item", "-Path", "evil.txt", "-Destination", ".agents"], [".agents/evil.txt", ".agents"]],
    ];
    for (const [exe, argv, expected] of cases) {
      const targets = gateWriteTargets(exe, argv);
      for (const path of expected) expect(targets).toContain(path);
      expect([exe, targets.some((t) => isProtectedSettingsFolderPath(t))]).toEqual([exe, true]);
    }
  });

  test("ordinary destinations and root archive extraction stay allowed", () => {
    for (const [exe, argv] of [
      ["tar", ["tar", "-xf", "archive.tar"]],
      ["cp", ["cp", "a.txt", "dist"]],
      ["cp", ["cp", "note.md", ".agents/notes.md"]],
      ["mv", ["mv", "a.txt", "dist/b.txt"]],
      ["copy-item", ["Copy-Item", "-Path", "a.txt", "-Destination", "dist"]],
      ["set-content", ["Set-Content", "-Path", "config.toml", "-Value", "x"]],
      ["robocopy", ["robocopy", "src", "dist"]],
    ] as [string, string[]][]) {
      const targets = gateWriteTargets(exe, argv);
      expect([exe, argv.join(" "), targets.filter((t) => isSelfConfigWritePath(t))]).toEqual([exe, argv.join(" "), []]);
    }
    const rootTar = gateWriteTargets("tar", ["tar", "-xf", "archive.tar"]);
    expect(rootTar).not.toContain(".cargo");
    expect(rootTar.some((t) => isProtectedSettingsFolderPath(t))).toBe(false);
  });

  test("build-mode write verdicts ask for protected folders and allow ordinary folders", () => {
    const h = setup();
    try {
      for (const command of [
        "tar -xf archive.tar -C .cargo",
        "tar -xf archive.tar -C .agents",
        "cp evil.txt .cargo",
        "cp -t .agents evil.txt",
        "unzip archive.zip -d .cargo",
        "robocopy src .cargo config.toml",
        "robocopy src .agents",
        "xcopy evil.txt .cargo",
        "rsync -av src .cargo",
      ]) {
        expect([command, h.verdict(command)]).toEqual([command, "self_config"]);
      }
      for (const command of [
        "tar -xf archive.tar",
        "cp a.txt dist",
        "cp note.md .agents/notes.md",
        "cp a.txt .cargo-handoff",
        "mv a.txt dist/b.txt",
      ]) {
        expect([command, h.verdict(command)]).toEqual([command, "process_spawn"]);
      }
    } finally {
      h.done();
    }
  });
});

describe("PowerShell parameter prefixes expose write targets", () => {
  test("value-taking prefixes are parsed instead of becoming targets", () => {
    expect(gateWriteTargets("set-content", ["Set-Content", "-Va", "x", "-Pa", "uv.toml"])).toEqual(["uv.toml"]);
    expect(gateWriteTargets("out-file", ["Out-File", "-Enc", "utf8", "-FileP", "uv.toml"])).toEqual(["uv.toml"]);
    expect(gateWriteTargets("copy-item", ["Copy-Item", "-Dest", "uv.toml", "-Pa", "evil.txt"])).toContain("uv.toml");
    expect(gateWriteTargets("set-content", ["Set-Content", "-Path", "uv.toml", "-Value", "x"])).toEqual(["uv.toml"]);
  });

  test("ambiguous prefixes consume their value as a possible target", () => {
    expect(gateWriteTargets("set-content", ["Set-Content", "-Pa", "uv.toml"])).toContain("uv.toml");
    expect(gateWriteTargets("copy-item", ["Copy-Item", "-De", "out", "-Pa", "evil.txt"])).toContain("out");
    expect(gateWriteTargets("copy-item", ["Copy-Item", "-Path", "evil.txt", "-Dest", ".cargo"])).toContain(".cargo");
  });

  test("POSIX single-letter flags on cp and mv are not eaten as PowerShell prefixes", () => {
    expect(gateWriteTargets("cp", ["cp", "-p", "a", "b"])).toEqual(["b"]);
    expect(gateWriteTargets("cp", ["cp", "-r", "src", "dest"])).toEqual(["dest"]);
    expect(gateWriteTargets("cp", ["cp", "-rf", "src", "dest"])).toEqual(["dest"]);
    expect(programWriteTargets("mv", ["mv", "-f", "a", "b"])).toEqual([
      { path: "a", wholeTree: true },
      { path: "b", wholeTree: false },
    ]);
  });
});
