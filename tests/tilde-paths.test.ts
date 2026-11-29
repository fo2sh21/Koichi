import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInAllowedRoots, resolveInRoot } from "../src/tools/paths.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function root(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "lma-tilde-")));
  dirs.push(d);
  mkdirSync(join(d, "sub"));
  writeFileSync(join(d, "sub", "a.txt"), "x");
  return d;
}

const home = realpathSync(homedir());
const underHome = realpathSync(tmpdir()).toLowerCase().startsWith(home.toLowerCase());
const tilde = (abs: string) => `~${abs.slice(home.length)}`;

describe("a leading ~ means the home folder", () => {
  test.skipIf(!underHome)("the project root written with ~ resolves to the root", () => {
    const r = root();
    const res = resolveInAllowedRoots(r, [], tilde(join(r, "sub", "a.txt")));
    expect(res).toMatchObject({ status: "ok", abs: join(r, "sub", "a.txt"), inProjectRoot: true });
    expect(resolveInRoot(r, tilde(join(r, "sub")))).toMatchObject({ status: "ok" });
  });

  test.skipIf(!underHome)("run_cmd accepts a ~ cwd that is the project root", () => {
    const r = root();
    const res = runCmdTool.resolve!({ command: "node --version", cwd: tilde(r) }, r) as unknown as Record<string, unknown>;
    expect(res["reason"]).toBeUndefined();
    expect(res["inProjectRoot"]).toBe(true);
  });

  test("~ alone and ~/elsewhere stay outside the project root", () => {
    const r = root();
    expect(resolveInAllowedRoots(r, [], "~").status).not.toBe("ok");
    const outside = resolveInAllowedRoots(r, [], "~/lma-tilde-not-here/x.txt");
    expect(outside.status === "ok" || (outside.status === "missing" && outside.inProjectRoot)).toBe(false);
  });

  test("a ~/elsewhere cwd classifies as outside the project", () => {
    const r = root();
    expect(classifyCommand("node --version", { projectRoot: r, cwd: "~/lma-tilde-not-here" }).outsideWrite).toBe(true);
  });

  test("a ~ inside a name is left alone", () => {
    const r = root();
    expect(resolveInAllowedRoots(r, [], "sub/~a.txt")).toMatchObject({ status: "missing", inProjectRoot: true });
  });
});
