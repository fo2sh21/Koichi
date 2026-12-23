import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

let g: SmartGate;
beforeAll(() => {
  g = smartGate();
});
afterAll(() => g.close());

const CHANGES = [
  "schtasks /create /tn demo /tr calc /sc daily",
  "SCHTASKS.EXE /Delete /tn demo /f",
  "sc create demo binPath= demo.exe",
  "sc stop demo",
  "reg add HKCU\\Software\\Demo /v a /d b /f",
  "setx DEMO 1",
  "net user demo pass /add",
  "net stop demo",
  "taskkill /F /IM node.exe",
  "npm install -g demo",
  "npm --global install demo",
  "npm i demo --location=global",
  "bun add -g demo",
  "pnpm add -g demo",
  "yarn global add demo",
  "systemctl restart demo",
  "npx y && schtasks /create /tn demo",
  "cmd /c \"taskkill /F /IM node.exe\"",
];

const ORDINARY = [
  "schtasks",
  "schtasks /query",
  "sc query",
  "reg query HKCU\\Software\\Demo",
  "net user",
  "net start",
  "net user demo",
  "npm install demo",
  "bun install",
  "bun add demo",
  "npm ls -g",
  "yarn add global",
  "pip install demo",
  "git clone https://example.com/a.git",
];

function systemChange(command: string): boolean {
  const c = classifyCommand(command, { projectRoot: g.root });
  return c.effectClass === "persistent_effect" || (c.alsoEffects ?? []).includes("persistent_effect");
}

describe("commands that change the computer count as system changes", () => {
  for (const command of CHANGES) {
    test(command, () => {
      expect(systemChange(command)).toBe(true);
    });
  }
  test("build and smart stop for one, auto runs it", () => {
    expect(g.cmd("bun add -g demo")).toEqual({ build: "person", smart: "person", auto: "allow" });
    expect(g.cmd("npx y && npm install -g demo")).toEqual({ build: "person", smart: "person", auto: "allow" });
  });
});

describe("reading system state and project installs stay free", () => {
  for (const command of ORDINARY) {
    test(command, () => {
      expect(systemChange(command)).toBe(false);
    });
  }
  test("a project install runs in build", () => {
    expect(g.cmd("bun add demo").build).toBe("allow");
  });
});
