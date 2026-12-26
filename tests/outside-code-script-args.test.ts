import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

let base: string;
let project: string;
let fakeBin: string;

const FILES: Record<string, string> = {
  "main.ts": "// main script\n",
  "main.sh": "#!/bin/sh\necho ok\n",
  "main.ps1": "Write-Output ok\n",
  "main.py": "print(1)\n",
  "helper.js": "module.exports = {};\n",
  "tsconfig.json": "{}\n",
  "data.txt": "one\n",
  "data.db": "one\n",
};

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-code-script-")));
  project = join(base, "project");
  fakeBin = join(base, "bin");
  mkdirSync(project, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(project, name), text);
  writeFileSync(join(fakeBin, "stub.js"), "// stub\n");
  const ext = process.platform === "win32" ? ".cmd" : "";
  for (const name of ["node", "deno", "bun", "bash", "sh", "zsh", "pwsh", "powershell", "tsx", "ts-node"]) {
    const content = process.platform === "win32"
      ? `@echo off\nnode "%~dp0\\stub.js" %*\n`
      : "#!/bin/sh\nexit 0\n";
    writeFileSync(join(fakeBin, `${name}${ext}`), content, { mode: 0o755 });
  }
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

function look(command: string, args: string[]) {
  const absolute = args.map((arg) => (Object.hasOwn(FILES, arg) ? join(project, arg) : arg));
  const item = outsideItem("mcp-server", "runner", { command, args: absolute }, { layer: "user", definedIn: "config.json" });
  return inspectItem(item, { projectRoot: project, env: { PATH: fakeBin } });
}

function expectCodeAndData(command: string, args: string[], codeFile: string, dataFile: string) {
  const before = look(command, args);
  expect(typeof before.codeHash).toBe("string");
  writeFileSync(join(project, codeFile), `${FILES[codeFile]!}// changed\n`);
  const codeChanged = look(command, args);
  expect(codeChanged.codeHash).not.toBe(before.codeHash);
  writeFileSync(join(project, codeFile), FILES[codeFile]!);

  writeFileSync(join(project, dataFile), `${FILES[dataFile]!}changed\n`);
  const dataChanged = look(command, args);
  expect(dataChanged.codeHash).toBe(before.codeHash);
  writeFileSync(join(project, dataFile), FILES[dataFile]!);
}

describe("script runners count the script as code and not the data file", () => {
  test("deno boolean permission flags do not swallow the script argument", () => {
    expectCodeAndData("deno", ["run", "--allow-read", "main.ts", "data.db"], "main.ts", "data.db");
    expectCodeAndData("deno", ["run", "--allow-read", "--deny-net", "main.ts", "data.db"], "main.ts", "data.db");
  });

  test("bun flags with no separate value do not swallow the script argument", () => {
    expectCodeAndData("bun", ["--hot", "main.ts", "data.txt"], "main.ts", "data.txt");
    expectCodeAndData("bun", ["--node-modules-dir", "main.ts", "data.txt"], "main.ts", "data.txt");
    expectCodeAndData("bun", ["--vendor", "main.ts", "data.txt"], "main.ts", "data.txt");
  });

  test("shells, powershell, tsx and ts-node count their script file as code", () => {
    expectCodeAndData("bash", ["main.sh", "data.txt"], "main.sh", "data.txt");
    expectCodeAndData("sh", ["main.sh", "data.txt"], "main.sh", "data.txt");
    expectCodeAndData("zsh", ["main.sh", "data.txt"], "main.sh", "data.txt");
    expectCodeAndData("pwsh", ["-File", "main.ps1", "data.txt"], "main.ps1", "data.txt");
    expectCodeAndData("powershell", ["-File", "main.ps1", "data.txt"], "main.ps1", "data.txt");
    expectCodeAndData("tsx", ["main.ts", "data.txt"], "main.ts", "data.txt");
    expectCodeAndData("ts-node", ["main.ts", "data.txt"], "main.ts", "data.txt");
    expectCodeAndData("ts-node", ["--project", "tsconfig.json", "main.ts", "data.txt"], "main.ts", "data.txt");
  });

  test("an interpreter flag that takes a separate file value still works", () => {
    expectCodeAndData("node", ["--require", "helper.js", "main.ts", "data.txt"], "main.ts", "data.txt");
  });
});
