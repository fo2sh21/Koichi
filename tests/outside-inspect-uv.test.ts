import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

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
