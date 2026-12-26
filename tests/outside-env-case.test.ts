import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { childEnv } from "../src/tools/run_cmd/env.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-env-case-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test.if(process.platform === "win32")("Windows keeps one spelling of a case-variant variable, matching program lookup", async () => {
  const project = join(base, "project");
  const stateDir = join(base, "state");
  const dirA = join(base, "dirA");
  const dirB = join(base, "dirB");
  mkdirSync(project);
  mkdirSync(stateDir);
  mkdirSync(dirA);
  mkdirSync(dirB);

  const dup = childEnv(project, { Path: dirA, PATH: dirB });
  const pathKeys = Object.keys(dup).filter((k) => k.toUpperCase() === "PATH");
  expect(pathKeys).toHaveLength(1);
  expect(dup[pathKeys[0]!]).toBe(dirA);

  writeFileSync(join(project, "show.js"), "console.log(process.env.PATH || process.env.Path);\n");
  const nodeDir = "C:\\Program Files\\nodejs";
  const env = {
    Path: `${nodeDir};${dirA}`,
    PATH: `${nodeDir};${dirB}`,
    SYSTEMROOT: process.env.SYSTEMROOT ?? "C:\\Windows",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
  };
  const item = outsideItem("mcp-server", "dup", { command: "node", args: ["./show.js"] }, { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot: project, env }), person);
  const launcher = new OutsideLauncher({ stateDir, approvals, env });
  let out = "";
  try {
    const p = launcher.start(item, { sessionId: "s1", projectRoot: project, onOutput: (c) => (out += c.toString("utf8")) });
    await p.exited;
  } finally {
    await launcher.close();
  }
  expect(out).toContain("dirA");
  expect(out).not.toContain("dirB");
});
