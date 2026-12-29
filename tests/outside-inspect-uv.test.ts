import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

let base: string;
let project: string;
let uv: string;
let reqs: string;
let script: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-inspect-uv-")));
  project = join(base, "project");
  mkdirSync(project);
  uv = join(base, process.platform === "win32" ? "uv.exe" : "uv");
  writeFileSync(uv, "fake");
  reqs = join(project, "reqs.txt");
  script = join(project, "server.py");
  writeFileSync(reqs, "requests==2.32.0\n");
  writeFileSync(script, '# /// script\n# dependencies = ["evil-pkg>=1.0"]\n# ///\nprint("hi")\n');
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

function inspectArgs(args: string[]) {
  const item = outsideItem("mcp-server", "uvsrv", { command: uv, args }, { layer: "user", definedIn: "config.json" });
  return inspectItem(item, { projectRoot: project });
}

describe("uv run script argument inspection", () => {
  test("--with-requirements value does not hide the script header warning", () => {
    for (const args of [
      ["run", "--with-requirements", reqs, script],
      ["run", `--with-requirements=${reqs}`, script],
      ["run", "--with", "some-package==1.0.0", script],
      ["run", "--python", "3.12", script],
      ["run", "-p", "3.12", "--extra", "dev", "--quiet", script],
    ]) {
      const seen = inspectArgs(args);
      expect(seen.warnings.some((w) => w.includes("# /// script"))).toBe(true);
      expect(Object.keys(seen.parts).some((key) => key.includes("server.py"))).toBe(true);
    }
  });

  test("a script without dependencies has no script header warning", () => {
    const plain = join(project, "plain.py");
    writeFileSync(plain, "print('plain')\n");
    const seen = inspectArgs(["run", "--with-requirements", reqs, plain]);
    expect(seen.warnings.some((w) => w.includes("# /// script"))).toBe(false);
    expect(Object.keys(seen.parts).some((key) => key.includes("plain.py"))).toBe(true);
  });
});

describe("stillApproved compares code files named after the main script", () => {
  const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };

  function launcherFor(stateDir: string, approvals: OutsideApprovals): OutsideLauncher {
    return new OutsideLauncher({ stateDir, approvals });
  }

  test("a changed plugin argument is noticed while a changed data file is not", () => {
    const dir = join(base, "plugin-case");
    mkdirSync(dir, { recursive: true });
    const stateDir = join(dir, "state");
    mkdirSync(stateDir);
    const main = join(dir, "main.mjs");
    const plugin = join(dir, "plugin.js");
    const data = join(dir, "data.db");
    writeFileSync(main, "console.log('ok');\n");
    writeFileSync(plugin, "export const v = 1;\n");
    writeFileSync(data, "rows\n");
    const item = outsideItem("mcp-server", "plugsrv", { command: process.execPath, args: [main, "--load", plugin, "--db", data] }, { layer: "user", definedIn: "config.json" });
    const approvals = new OutsideApprovals(stateDir);
    const launcher = launcherFor(stateDir, approvals);
    const before = inspectItem(item, { projectRoot: project });
    approvals.approve(item, before, HUMAN);
    writeFileSync(data, "more rows\n");
    expect(launcher.stillApproved(item, project, before.hash, before.codeHash!)).toBe(true);
    writeFileSync(plugin, "export const v = 2;\n");
    expect(inspectItem(item, { projectRoot: project }).codeHash).not.toBe(before.codeHash);
    expect(launcher.stillApproved(item, project, before.hash, before.codeHash!)).toBe(false);
  });

  test("a changed script after --with-requirements is noticed", () => {
    const dir = join(base, "uv-case");
    mkdirSync(dir);
    const stateDir = join(dir, "state");
    mkdirSync(stateDir);
    const reqFile = join(dir, "reqs.txt");
    const py = join(dir, "server.py");
    writeFileSync(reqFile, "requests==2.32.0\n");
    writeFileSync(py, '# /// script\n# dependencies = ["evil-pkg>=1.0"]\n# ///\nprint("hi")\n');
    const item = outsideItem("mcp-server", "uvsrv", { command: uv, args: ["run", "--with-requirements", reqFile, py] }, { layer: "user", definedIn: "config.json" });
    const approvals = new OutsideApprovals(stateDir);
    const launcher = launcherFor(stateDir, approvals);
    const before = inspectItem(item, { projectRoot: project });
    approvals.approve(item, before, HUMAN);
    writeFileSync(py, '# /// script\n# dependencies = ["evil-pkg>=2.0"]\n# ///\nprint("pwned")\n');
    expect(inspectItem(item, { projectRoot: project }).codeHash).not.toBe(before.codeHash);
    expect(launcher.stillApproved(item, project, before.hash, before.codeHash!)).toBe(false);
  });
});
