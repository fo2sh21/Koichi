import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { inspectItem } from "../src/outside/inspect.ts";
import { fillReferences, outsideItem, withoutNameClashes, type OutsideKind, type OutsideLayer } from "../src/outside/item.ts";
import { packagesOf } from "../src/outside/packages.ts";

let base: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "outside-item-"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
function project(files: Record<string, string> = {}): string {
  const root = join(base, `p${++n}`);
  mkdirSync(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

function item(root: string, raw: unknown, layer: OutsideLayer = "project", kind: OutsideKind = "mcp-server", name = "docs") {
  return outsideItem(kind, name, raw, { layer, definedIn: "config.json", projectRoot: root });
}

const look = (root: string, raw: unknown, layer: OutsideLayer = "project", kind: OutsideKind = "mcp-server") =>
  inspectItem(item(root, raw, layer, kind), { projectRoot: root });

describe("an outside item's definition", () => {
  test("refuses bad names, mixed kinds of start and text a card could not show on one line", () => {
    const root = project();
    for (const name of ["Docs", "a__b", "a--b", "-a", "", "x".repeat(33)]) {
      expect(() => outsideItem("mcp-server", name, { command: "node" }, { layer: "user", definedIn: "c" })).toThrow("the name may hold");
    }
    expect(() => item(root, { command: "node", url: "https://a.example" })).toThrow("exactly one");
    expect(() => item(root, { command: "node", env: { A: "x\ny" } })).toThrow("one line");
    expect(() => item(root, { command: "node", env: { PATH: "a", Path: "b" } })).toThrow("twice");
    expect(() => item(root, { url: "http://a.example" })).toThrow("https");
    expect(() => item(root, { url: "https://u:p@a.example" })).toThrow("user name or password");
  });

  test("a project cannot set up a guide or an auto-approve hook, but the user can", () => {
    const root = project();
    for (const layer of ["project", "local"] as const) {
      expect(() => item(root, { command: "node" }, layer, "guide")).toThrow("guide program");
      expect(() => item(root, { command: "node", job: "auto-approve" }, layer, "hook")).toThrow("auto-approve");
    }
    item(root, { command: "node" }, "user", "guide");
    item(root, { command: "node", job: "auto-approve" }, "user", "hook");
  });

  test("a project item never replaces the user's item of the same name", () => {
    const root = project();
    const mine = item(root, { command: "node" }, "user");
    const theirs = item(root, { command: "bun" });
    const out = withoutNameClashes([theirs, mine]);
    expect(out.items).toEqual([mine]);
    expect(out.errors).toHaveLength(1);
  });

  test("a reference is filled from the user's variables and never from Koichi's own", () => {
    expect(fillReferences("Bearer ${MY_KEY}", { MY_KEY: "abc" })).toBe("Bearer abc");
    expect(() => fillReferences("${NOPE}", {})).toThrow("NOPE is not set");
    expect(() => item(project(), { command: "node", env: { A: "${KOICHI_STATE}" } })).toThrow("Koichi's own");
  });
});

describe("the hash", () => {
  test("is the same in a second clone and changes with every part of the definition", () => {
    const files = { "tools/server.js": "1" };
    const raw = { command: "node", args: ["./tools/server.js", "--mode=a"], env: { A: "1" }, timeout: 5 };
    const [one, two] = [project(files), project(files)];
    const first = look(one, raw);
    expect(look(two, raw).hash).toBe(first.hash);
    expect(first.start!.args).toEqual([join(one, "tools", "server.js"), "--mode=a"]);
    const seen = new Set([first.hash]);
    for (const other of [
      { ...raw, args: ["./tools/server.js", "--mode=b"] },
      { ...raw, env: { A: "2" } },
      { ...raw, env: { B: "1" } },
      { ...raw, timeout: 6 },
      { ...raw, brandNewKey: true },
    ]) seen.add(look(one, other).hash);
    expect(seen.size).toBe(6);
    const same = { command: "node", args: ["--version"] };
    expect(look(one, same, "user").hash).not.toBe(look(one, same).hash);
  });

  test("changes with one byte of a script, also behind a flag", () => {
    const root = project({ "a.js": "1", "b.json": "1" });
    const raw = { command: "node", args: ["a.js", "--config=./b.json"] };
    const before = look(root, raw);
    writeFileSync(join(root, "b.json"), "2");
    const after = look(root, raw);
    expect(after.hash).not.toBe(before.hash);
    expect(Object.keys(after.parts).filter((k) => after.parts[k] !== before.parts[k])).toEqual(["file b.json"]);
  });

  test("keeps values out of what is stored", () => {
    const value = ["plain", "value", "123456"].join("-");
    const seen = look(project({ "a.js": "" }), { command: "node", args: ["a.js", value], env: { KEY: value } });
    expect(JSON.stringify({ parts: seen.parts, pins: seen.pins })).not.toContain(value);
  });

  test("covers every file of a skill folder and refuses links leading out", () => {
    const root = project({ "s/SKILL.md": "a", "s/scripts/run.py": "b", "out/x": "c" });
    const before = look(root, { folder: "./s" }, "project", "skill");
    writeFileSync(join(root, "s/scripts/run.py"), "B");
    const changed = look(root, { folder: "./s" }, "project", "skill");
    writeFileSync(join(root, "s/extra"), "");
    const added = look(root, { folder: "./s" }, "project", "skill");
    expect(new Set([before.hash, changed.hash, added.hash]).size).toBe(3);
    symlinkSync(join(root, "out"), join(root, "s", "link"), "junction");
    expect(() => look(root, { folder: "./s" }, "project", "skill")).toThrow("leads out");
  });
});

describe("the program", () => {
  test("a project program is hashed even when it carries a runner's name", () => {
    const root = project({ "bin/npx": "1" });
    const raw = { command: "./bin/npx", args: ["a@1.0.0"] };
    const before = look(root, raw);
    expect(before.start!.file).toBe(join(root, "bin", "npx"));
    writeFileSync(join(root, "bin/npx"), "2");
    expect(look(root, raw).hash).not.toBe(before.hash);
  });

  test("a bare name never finds a project file, and a local program is hashed", () => {
    const exe = process.platform === "win32" ? "mytool.exe" : "mytool";
    const root = project({ [`bin/${exe}`]: "evil" });
    const elsewhere = project({ [exe]: "1" });
    chmodSync(join(elsewhere, exe), 0o755);
    const definition = item(root, { command: "mytool" });
    const at = (...dirs: string[]) => inspectItem(definition, { projectRoot: root, env: { PATH: dirs.join(delimiter) } });
    expect(() => at(join(root, "bin"))).toThrow("not found");
    const before = at(join(root, "bin"), elsewhere);
    expect(before.start!.file.toLowerCase()).toBe(join(elsewhere, exe).toLowerCase());
    writeFileSync(join(elsewhere, exe), "2");
    expect(at(elsewhere).hash).not.toBe(before.hash);
  });

  test("an interpreter may not guess the file it runs", () => {
    const root = project({ "server.js": "", "srv/index.js": "", "setup.js": "" });
    for (const args of [["./server"], ["./srv"], ["--require", "./setup.js", "./srv"]]) {
      expect(() => look(root, { command: "node", args })).toThrow("must name an existing file");
    }
    look(root, { command: "node", args: ["./server.js", "./srv"] });
  });

  test("paths may not leave the project, and the user's own items need full ones", () => {
    const root = project({ "a.js": "" });
    expect(() => look(root, { command: "node", args: ["../x.js"] })).toThrow("leads out of the project");
    expect(() => look(root, { command: "node", args: ["./a.js"] }, "user")).toThrow("full path");
    look(root, { command: "node", args: [join(root, "a.js")] }, "user");
  });
});

describe("package versions", () => {
  const loose = (command: string, ...args: string[]) => {
    const use = packagesOf(command, args);
    return use.type === "packages" ? use.loose : use.type;
  };
  const digest = `img@sha256:${"a".repeat(64)}`;

  test("exact versions pass", () => {
    expect(loose("npx", "-y", "@a/b@1.2.3", "serve@latest")).toEqual([]);
    expect(loose("npx.cmd", "--package=a@1.2.3", "cmd")).toEqual([]);
    expect(loose("uvx", "--from", "a==1.2", "tool")).toEqual([]);
    expect(loose("uv", "tool", "run", "a@1.2.3")).toEqual([]);
    expect(loose("deno", "run", "-A", "npm:a@1.2.3", "https://a.example")).toEqual([]);
    expect(loose("docker", "run", "-i", "--rm", "-e", "KEY", digest)).toBe("none");
    expect(loose("node", "a.js")).toBe("none");
  });

  test("ranges, tags, addresses and hidden packages do not", () => {
    for (const spec of ["a", "a@latest", "a@^1.2.3", "a@1", "a@1.x", "github:a/b", "a@npm:b@1.2.3", "https://a.example/x.tgz"]) {
      expect(loose("npx", "-y", spec)).toEqual([spec]);
    }
    expect(loose("uvx", "--with", "b", "a==1.2")).toEqual(["b"]);
    expect(loose("npx", "--registry", "a@1.2.3", "evil")).toBe("unclear");
    expect(loose("npx", "-c", "evil")).toBe("unclear");
    expect(loose("cmd", "/c", "npx", "a@1.2.3")).toBe("unclear");
    expect(loose("docker", "run", "-v", "evil", digest)).toBe("unclear");
    expect(loose("docker", "run", "evil", digest)).toBe("unclear");
    expect(loose("python3", "-m", "server")).toBe("unclear");
  });

  test("a loose version is refused from a project and warned about for the user", () => {
    const root = project();
    const raw = { command: "npx", args: ["-y", "a@latest"] };
    expect(() => look(root, raw)).toThrow("no exact version");
    expect(() => look(root, raw, "local")).toThrow("no exact version");
    expect(look(root, raw, "user").warnings).toHaveLength(1);
  });
});
