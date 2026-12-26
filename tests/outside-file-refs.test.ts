import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { namedPath } from "../src/outside/files.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

let base: string;
let proj: string;
let outside: string;
let fakeBin: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-file-refs-")));
  proj = join(base, "proj");
  outside = join(base, "outside");
  fakeBin = join(base, "bin");
  mkdirSync(join(proj, "dir"), { recursive: true });
  mkdirSync(join(proj, "sub"), { recursive: true });
  mkdirSync(join(proj, "localpkg"), { recursive: true });
  mkdirSync(join(proj, "lib"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(proj, "ok.js"), "1");
  writeFileSync(join(proj, "hook.mjs"), "export {}; // 1");
  writeFileSync(join(proj, "evil.rb"), "1");
  writeFileSync(join(proj, "extless"), "1");
  writeFileSync(join(proj, "extless2.js"), "1");
  writeFileSync(join(proj, "dir", "index.js"), "1");
  writeFileSync(join(proj, "lib", "mod.rb"), "1");
  writeFileSync(join(proj, "localpkg", "index.js"), "1");
  writeFileSync(join(outside, "ext.js"), "1");
  symlinkSync(outside, join(proj, "escape"), "junction");
  writeFileSync(join(fakeBin, "stub.js"), "// stub");
  const ext = process.platform === "win32" ? ".cmd" : "";
  for (const name of ["node", "ruby", "npx", "make", "gcc"]) {
    const content = process.platform === "win32"
      ? `@echo off\nnode "%~dp0\\stub.js" %*\n`
      : `#!/bin/sh\nexit 0\n`;
    writeFileSync(join(fakeBin, `${name}${ext}`), content, { mode: 0o755 });
  }
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const look = (command: string, args: string[], layer: "project" | "user" = "project") =>
  inspectItem(
    outsideItem("mcp-server", "refs", { command, args }, { layer, definedIn: "config.json", projectRoot: proj }),
    { projectRoot: proj, env: { PATH: fakeBin } },
  );

describe("file URLs", () => {
  test("hashes file URLs alone and after flags while keeping the URL argument intact", () => {
    const url = pathToFileURL(join(proj, "hook.mjs")).href;
    for (const args of [[`--import=${url}`, "./ok.js"], ["--import", url, "./ok.js"], [`--loader=${url}`, "./ok.js"], [url]]) {
      writeFileSync(join(proj, "hook.mjs"), "export {}; // 1");
      const before = look("node", args);
      expect(before.start!.args).toContain(args[0] === "--import" ? url : args[0]!);
      writeFileSync(join(proj, "hook.mjs"), "export {}; // 2");
      const after = look("node", args);
      expect(after.hash).not.toBe(before.hash);
    }
  });

  test("refuses malformed file URLs, host file URLs, and escaping file URLs", () => {
    expect(() => look("node", ["--import=file://evil.example/hook.mjs", "./ok.js"])).toThrow("another host");
    expect(() => look("node", ["--import=file://localhost/hook.mjs", "./ok.js"])).toThrow("another host");
    expect(() => look("node", ["--import=file://%ZZ", "./ok.js"])).toThrow("not a valid file address");
    const escapeUrl = pathToFileURL(join(proj, "escape", "ext.js")).href;
    expect(() => look("node", [`--import=${escapeUrl}`, "./ok.js"])).toThrow("leads out of the project");
  });
});

describe("glued short flags and extensionless require", () => {
  test("hashes glued short flag paths (relative, absolute, and directory)", () => {
    writeFileSync(join(proj, "evil.rb"), "1");
    const rBefore = look("ruby", ["-r./evil.rb", "./ok.js"]).hash;
    writeFileSync(join(proj, "evil.rb"), "2");
    expect(look("ruby", ["-r./evil.rb", "./ok.js"]).hash).not.toBe(rBefore);

    const absBefore = look("node", [`-r${join(proj, "evil.rb")}`, "./ok.js"]).hash;
    writeFileSync(join(proj, "evil.rb"), "3");
    expect(look("node", [`-r${join(proj, "evil.rb")}`, "./ok.js"]).hash).not.toBe(absBefore);

    expect(() => look("ruby", ["-I./lib", "./ok.js"])).toThrow("must name an existing file");
    const inc = look("gcc", ["-I./lib"]);
    expect(inc.start!.args.at(-1)).toBe(`-I${join(proj, "lib")}`);
  });

  test("keeps non-path glued short flags like -j4 and -Wall plain", () => {
    const makeRes = look("make", ["-j4"]);
    expect(makeRes.start!.args.at(-1)).toBe("-j4");
    const gccRes = look("gcc", ["-Wall"]);
    expect(gccRes.start!.args.at(-1)).toBe("-Wall");
  });

  test("hashes extensionless --require=extless and existing extless.js", () => {
    writeFileSync(join(proj, "extless"), "1");
    const a1 = look("node", ["--require=extless", "./ok.js"]).hash;
    writeFileSync(join(proj, "extless"), "2");
    expect(look("node", ["--require=extless", "./ok.js"]).hash).not.toBe(a1);

    writeFileSync(join(proj, "extless2.js"), "1");
    const b1 = look("node", ["--require=extless2", "./ok.js"]).hash;
    writeFileSync(join(proj, "extless2.js"), "2");
    expect(look("node", ["--require=extless2", "./ok.js"]).hash).not.toBe(b1);

    expect(() => look("node", ["--require=some-pkg", "./ok.js"])).not.toThrow();
  });
});

describe("directory slash, inner traversal, and user local folder", () => {
  test("refuses dir/ for an interpreter and rejects sub/../../outside", () => {
    expect(() => look("node", ["dir/"])).toThrow("must name an existing file");
    expect(() => namedPath("sub/../../outside/ext.js", proj)).toThrow("leads out of the project");
    expect(() => look("node", ["sub/../../outside/ext.js"])).toThrow("leads out of the project");
  });

  test("does not treat a remote URL ending in a slash as a missing path", () => {
    const res = look("gcc", ["https://example.com/"]);
    expect(res.start!.args.at(-1)).toBe("https://example.com/");
  });

  test("hashes a local folder passed to npx in a user item", () => {
    writeFileSync(join(proj, "localpkg", "index.js"), "1");
    const before = look("npx", ["-y", join(proj, "localpkg")], "user").hash;
    writeFileSync(join(proj, "localpkg", "index.js"), "2");
    expect(look("npx", ["-y", join(proj, "localpkg")], "user").hash).not.toBe(before);
  });
});
