import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { packagesOf } from "../src/outside/packages.ts";

let base: string;
let proj: string;
let fakeBin: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-runners-")));
  proj = join(base, "proj");
  fakeBin = join(base, "bin");
  mkdirSync(proj, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(proj, "server.js"), "1");
  writeFileSync(join(proj, "server.ts"), "1");
  writeFileSync(join(proj, "x.ts"), "1");
  writeFileSync(join(proj, "x.py"), "print(1)");
  writeFileSync(join(fakeBin, "stub.js"), "// stub");
  const ext = process.platform === "win32" ? ".cmd" : "";
  for (const name of ["node", "npm", "pnpm", "yarn", "bun", "uv", "pipx", "deno", "python", "pythonw", "npx"]) {
    const content = process.platform === "win32"
      ? `@echo off\nnode "%~dp0\\stub.js" %*\n`
      : `#!/bin/sh\nexit 0\n`;
    writeFileSync(join(fakeBin, `${name}${ext}`), content, { mode: 0o755 });
  }
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const look = (command: string, args: string[], layer: "project" | "user" = "project") =>
  inspectItem(
    outsideItem("mcp-server", "runner", { command, args }, { layer, definedIn: "config.json", projectRoot: proj }),
    { projectRoot: proj, env: { PATH: fakeBin } },
  );

describe("runner flags and subcommands", () => {
  test("never classifies runner flags, uv run packages, deno flags/eval, package.json scripts, or pythonw -m as none", () => {
    const blocked: Array<[string, string[]]> = [
      ["npm", ["--yes", "exec", "evil-unpinned"]],
      ["npm", ["-y", "exec", "evil-unpinned"]],
      ["npm", ["--silent", "exec", "evil-unpinned"]],
      ["npm", ["--prefix", proj, "exec", "-y", "evil-unpinned@latest"]],
      ["npm", ["--registry=https://evil.example", "exec", "evil-unpinned"]],
      ["npm", ["run", "start"]],
      ["pnpm", ["--silent", "dlx", "evil-unpinned"]],
      ["pnpm", ["--dir", proj, "dlx", "evil-unpinned@latest"]],
      ["pnpm", ["dev"]],
      ["yarn", ["--silent", "dlx", "evil-unpinned"]],
      ["yarn", ["dev"]],
      ["bun", ["--bun", "x", "evil-unpinned"]],
      ["bun", ["--silent", "x", "evil-unpinned"]],
      ["bun", ["--cwd", proj, "x", "evil-unpinned@latest"]],
      ["bun", ["run", "dev"]],
      ["uv", ["--quiet", "tool", "run", "evil-unpinned"]],
      ["uv", ["--directory", proj, "tool", "run", "evil-unpinned"]],
      ["uv", ["run", "--with", "evil-unpinned", "evil-unpinned"]],
      ["uv", ["run", "evil-unpinned"]],
      ["pipx", ["--quiet", "run", "evil-unpinned"]],
      ["deno", ["--allow-all", "run", "npm:evil@latest"]],
      ["deno", ["run", "--import-map", "map.json", "npm:evil@latest"]],
      ["deno", ["run", "-c", "deno.json", "npm:evil@latest"]],
      ["deno", ["eval", "import('npm:evil')"]],
      ["pythonw", ["-m", "server"]],
      ["python3.13t", ["-m", "server"]],
    ];
    for (const [command, args] of blocked) {
      expect(packagesOf(command, args).type).not.toBe("none");
      if (command !== "python3.13t") {
        expect(() => look(command, args)).toThrow("a project item must name one");
      }
    }
  });

  test("keeps normal script invocations working", () => {
    const allowed: Array<[string, string[]]> = [
      ["node", ["./server.js"]],
      ["bun", ["./server.ts"]],
      ["bun", ["run", "./server.ts"]],
      ["deno", ["run", "./x.ts"]],
      ["python", ["./x.py"]],
      ["uv", ["run", "./x.py"]],
    ];
    for (const [command, args] of allowed) {
      expect(packagesOf(command, args).type).toBe("none");
      expect(() => look(command, args)).not.toThrow();
    }
  });

  test("stops parsing runner flags at --", () => {
    const use = packagesOf("npx", ["--", "-p", "a@1.2.3"]);
    expect(use.type).toBe("packages");
    if (use.type === "packages") {
      expect(use.specs).toEqual(["-p"]);
      expect(use.loose).toEqual(["-p"]);
    }
    expect(packagesOf("npx", ["-y", "--", "a@1.2.3"]).type).toBe("packages");
  });

  test("stops checking python -m at the script or -- and skips -W/-X values", () => {
    expect(packagesOf("python3", ["./x.py", "-max", "5"]).type).toBe("none");
    expect(packagesOf("python3", ["./x.py", "-m", "foo"]).type).toBe("none");
    expect(packagesOf("python3", ["--", "-m", "foo"]).type).toBe("none");
    expect(packagesOf("python3", ["-W", "-m", "./x.py"]).type).toBe("none");
    expect(packagesOf("python3", ["-X", "max", "./x.py"]).type).toBe("none");
    expect(packagesOf("python3", ["-Xmax", "./x.py"]).type).toBe("none");
    expect(packagesOf("python3", ["-W", "ignore", "-m", "server"]).type).toBe("unclear");
    expect(packagesOf("python3", ["-X", "dev", "-um", "server"]).type).toBe("unclear");
    expect(packagesOf("python3", ["-c", "print('-m')"]).type).toBe("none");
  });

  test("treats uv run scripts with # /// script dependencies as unclear for projects and warns for users", () => {
    const withDeps = join(proj, "with-deps.py");
    const emptyDeps = join(proj, "empty-deps.py");
    writeFileSync(withDeps, '# /// script\n# dependencies = [\n#   "requests<3",\n# ]\n# ///\nprint(1)\n');
    writeFileSync(emptyDeps, '# /// script\n# requires-python = ">=3.11"\n# dependencies = []\n# ///\nprint(1)\n');

    expect(() => look("uv", ["run", "./with-deps.py"], "project")).toThrow("script header");
    const userSeen = look("uv", ["run", withDeps], "user");
    expect(userSeen.warnings.some((w) => w.includes("script header"))).toBe(true);
    expect(() => look("uv", ["run", "./empty-deps.py"], "project")).not.toThrow();
    expect(() => look("uv", ["run", "./x.py"], "project")).not.toThrow();
  });
});
