import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
let state: string;

function dir(...parts: string[]): string {
  const path = join(base, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "rt72o-child-path-")));
  state = dir("state");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function baseEnv(pathKey: string, value: string): NodeJS.ProcessEnv {
  return {
    [pathKey]: value,
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot ?? "", PATHEXT: process.env.PATHEXT ?? "" }
      : {}),
  };
}

describe("approved outside child PATH", () => {
  test("project folders are removed and the other PATH entries keep their order", async () => {
    const projectRoot = dir("proj-a");
    const projectBinA = dir("proj-a", "bin");
    const projectBinB = dir("proj-a", "vendor", "bin");
    const externalOne = dir("ext-one");
    const externalTwo = dir("ext-two");
    const script = join(externalOne, "print-path.js");
    writeFileSync(script, 'process.stdout.write(JSON.stringify(process.env.PATH ?? process.env.Path ?? ""));\n', "utf8");
    const item = outsideItem(
      "mcp-server",
      "path-check",
      { command: process.execPath, args: [script] },
      { layer: "user", definedIn: join(base, "user-config.json") },
    );
    const entries = [projectBinA, externalOne, projectBinB, externalTwo];
    const env = baseEnv("PATH", entries.join(delimiter));
    const approvals = new OutsideApprovals(state);
    approvals.approve(item, inspectItem(item, { projectRoot, env }), person);
    const launcher = new OutsideLauncher({ stateDir: state, approvals, env });
    try {
      const res = await launcher.run(item, { sessionId: "s1", projectRoot });
      const seen = (JSON.parse(res.stdout) as string).split(delimiter);
      expect(seen).toEqual([externalOne, externalTwo]);
      expect(seen).not.toContain(projectBinA);
      expect(seen).not.toContain(projectBinB);
    } finally {
      await launcher.close();
    }
  });

  test.if(process.platform === "win32")("a Windows Path key is stripped the same way", async () => {
    const projectRoot = dir("win-proj");
    const projectBin = dir("win-proj", "bin");
    const externalOne = dir("win-ext-one");
    const externalTwo = dir("win-ext-two");
    const script = join(externalOne, "print-path.js");
    writeFileSync(script, 'process.stdout.write(JSON.stringify(process.env.PATH ?? process.env.Path ?? ""));\n', "utf8");
    const item = outsideItem(
      "mcp-server",
      "win-path-check",
      { command: process.execPath, args: [script] },
      { layer: "user", definedIn: join(base, "win-user-config.json") },
    );
    const env = baseEnv("Path", [projectBin, externalOne, externalTwo].join(delimiter));
    const approvals = new OutsideApprovals(state);
    approvals.approve(item, inspectItem(item, { projectRoot, env }), person);
    const launcher = new OutsideLauncher({ stateDir: state, approvals, env });
    try {
      const res = await launcher.run(item, { sessionId: "s2", projectRoot });
      const seen = (JSON.parse(res.stdout) as string).split(delimiter);
      expect(seen).toEqual([externalOne, externalTwo]);
    } finally {
      await launcher.close();
    }
  });
});
