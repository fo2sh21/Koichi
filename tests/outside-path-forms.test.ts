import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "../src/core/state-dir.ts";
import { buildHeaders } from "../src/mcp/http-helpers.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { envCandidates, isDeviceOrNetworkPath } from "../src/outside/env-paths.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { fillReferences, outsideItem, type OutsideItem } from "../src/outside/item.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-path-forms-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

let count = 0;
interface Work { root: string; project: string; state: string; script: string; program: string }
function work(): Work {
  const root = join(base, `w${++count}`);
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  const script = join(root, "main.js");
  writeFileSync(script, "process.exit(0);\n");
  const program = join(root, "program.bin");
  writeFileSync(program, "program\n");
  return { root, project, state, script, program };
}
const slash = (p: string): string => p.replaceAll("\\", "/");

function make(w: Work, layer: "user" | "project", env: Record<string, string>, kind: "hook" | "mcp-server" = "mcp-server"): OutsideItem {
  const raw = { ...(kind === "hook" ? { job: "notify" } : {}), command: w.program, args: [w.script], env };
  const source = layer === "user" ? { layer, definedIn: "config.json" } : { layer, definedIn: "config.json", projectRoot: w.project };
  return outsideItem(kind, "forms", raw, source);
}

function seen(w: Work, layer: "user" | "project", env: Record<string, string>, opts: { env?: NodeJS.ProcessEnv; kind?: "hook" | "mcp-server" } = {}) {
  return inspectItem(make(w, layer, env, opts.kind), { projectRoot: w.project, env: opts.env ?? {} });
}

const cardFor = (w: Work, item: OutsideItem, env: NodeJS.ProcessEnv = {}) =>
  itemCard(item, new OutsideApprovals(w.state), { projectRoot: w.project, env });

function warningFor(what: string, label: string): string {
  return `${what} names ${label}, which can change without a new question; list it under code to have it checked`;
}

describe("variable paths across forms", () => {
  test("a reference whose value is a list names each path with its own label and never shows the filled text", () => {
    for (const layer of ["user", "project"] as const) {
      const w = work();
      const libA = join(w.root, "libA");
      const libB = join(w.root, "libB");
      mkdirSync(libA);
      mkdirSync(libB);
      writeFileSync(join(libA, "one.js"), "1");
      writeFileSync(join(libB, "one.js"), "1");
      const env = { MY_LIST: `${libA};${libB}` };
      const item = make(w, layer, { LIST: "${MY_LIST}" });
      const got = inspectItem(item, { projectRoot: w.project, env });
      const labels = [`\${MY_LIST} (1)`, `\${MY_LIST} (2)`];
      expect(got.warnings).toEqual([warningFor("variable LIST", labels[0]!), warningFor("variable LIST", labels[1]!)]);
      expect(got.parts[`not covered ${labels[0]}`]).toBe("not covered");
      expect(got.parts[`not covered ${labels[1]}`]).toBe("not covered");
      const text = JSON.stringify({ parts: got.parts, pins: got.pins, warnings: got.warnings });
      for (const filled of [libA, slash(libA), libB, slash(libB)]) expect(text).not.toContain(filled);
      const lines = cardFor(w, item, env).lines;
      expect(lines).toContain(`Warning: ${warningFor("variable LIST", labels[0]!)}`);
      expect(lines).toContain(`Warning: ${warningFor("variable LIST", labels[1]!)}`);
      for (const filled of [libA, slash(libA), libB, slash(libB)]) expect(lines.join("\n")).not.toContain(filled);
    }
  });

  test("a loader variable filled from a list hashes every folder and every file", () => {
    const w = work();
    const libA = join(w.root, "libA");
    const libB = join(w.root, "libB");
    mkdirSync(libA);
    mkdirSync(libB);
    writeFileSync(join(libA, "one.js"), "1");
    writeFileSync(join(libB, "two.js"), "1");
    const refEnv = { MY_LIST: `${libA};${libB}`, MY_FILES: `${libA}/one.js;${libB}/two.js` };
    const folders = inspectItem(make(w, "user", { NODE_PATH: "${MY_LIST}" }, "hook"), { projectRoot: w.project, env: refEnv });
    expect(folders.warnings).toEqual(["variable NODE_PATH can load extra code or settings"]);
    expect(folders.parts["file ${MY_LIST} (1)/one.js"]).toBeDefined();
    expect(folders.parts["file ${MY_LIST} (2)/two.js"]).toBeDefined();
    writeFileSync(join(libB, "two.js"), "2");
    expect(inspectItem(make(w, "user", { NODE_PATH: "${MY_LIST}" }, "hook"), { projectRoot: w.project, env: refEnv }).hash).not.toBe(folders.hash);

    writeFileSync(join(libB, "two.js"), "1");
    const files = inspectItem(make(w, "user", { MY_PRELOAD: "${MY_FILES}" }), { projectRoot: w.project, env: refEnv });
    expect(files.warnings).toEqual([]);
    expect(files.parts["file ${MY_FILES} (1)"]).toBeDefined();
    expect(files.parts["file ${MY_FILES} (2)"]).toBeDefined();
    const text = JSON.stringify({ parts: files.parts, pins: files.pins, warnings: files.warnings });
    for (const filled of [libA, slash(libA), libB, slash(libB)]) expect(text).not.toContain(filled);
    writeFileSync(join(libB, "two.js"), "3");
    expect(inspectItem(make(w, "user", { MY_PRELOAD: "${MY_FILES}" }), { projectRoot: w.project, env: refEnv }).hash).not.toBe(files.hash);
  });

  test("an unlisted explicit path that cannot be resolved is named as not covered, including ./ ../ and invalid file URLs", () => {
    const w = work();
    for (const value of ["./lib", "../up", "file://other-host/x", "~/home-lib", "~\\home-lib"]) {
      const item = make(w, "user", { MY_PATH: value });
      const got = inspectItem(item, { projectRoot: w.project });
      const expectedLabel = value.startsWith("~\\") ? value : value;
      expect(got.warnings).toEqual([warningFor("variable MY_PATH", expectedLabel)]);
      expect(got.parts[`not covered ${expectedLabel}`]).toBe("not covered");
      expect(cardFor(w, item).lines).toContain(`Warning: ${warningFor("variable MY_PATH", expectedLabel)}`);
    }
  });

  test("a comma list names every path and a real file with a comma in its name is still hashed", () => {
    const w = work();
    const libA = join(w.root, "libA");
    const libB = join(w.root, "libB");
    mkdirSync(libA);
    mkdirSync(libB);
    const item = make(w, "user", { MY_LIST: `${libA},${libB}` });
    const got = inspectItem(item, { projectRoot: w.project });
    expect(got.warnings).toEqual([warningFor("variable MY_LIST", slash(libA)), warningFor("variable MY_LIST", slash(libB))]);
    const lines = cardFor(w, item).lines;
    expect(lines).toContain(`Warning: ${warningFor("variable MY_LIST", slash(libA))}`);
    expect(lines).toContain(`Warning: ${warningFor("variable MY_LIST", slash(libB))}`);

    const commaFile = join(w.root, "a,b.js");
    writeFileSync(commaFile, "1");
    const comma = make(w, "user", { MY_PLUGIN: commaFile });
    const first = inspectItem(comma, { projectRoot: w.project });
    expect(first.warnings).toEqual([]);
    expect(first.parts[`file ${slash(commaFile)}`]).toBeDefined();
    writeFileSync(commaFile, "2");
    expect(inspectItem(comma, { projectRoot: w.project }).hash).not.toBe(first.hash);
  });

  test("JSON keys and deeply nested values are read and the same label warns once per variable", () => {
    const w = work();
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    const keyItem = make(w, "user", { MY_JSON: JSON.stringify({ [lib]: true }) });
    expect(inspectItem(keyItem, { projectRoot: w.project }).warnings).toEqual([warningFor("variable MY_JSON", slash(lib))]);
    expect(cardFor(w, keyItem).lines).toContain(`Warning: ${warningFor("variable MY_JSON", slash(lib))}`);
    let nested: unknown = lib;
    for (let i = 0; i < 70; i++) nested = { a: nested };
    const deepItem = make(w, "user", { MY_DEEP: JSON.stringify(nested) });
    expect(inspectItem(deepItem, { projectRoot: w.project }).warnings).toEqual([warningFor("variable MY_DEEP", slash(lib))]);

    const twice = make(w, "user", { MY_TWICE: `${lib};${pathToFileURL(lib).href}` });
    const got = inspectItem(twice, { projectRoot: w.project });
    expect(got.warnings).toEqual([warningFor("variable MY_TWICE", slash(lib))]);
    expect(cardFor(w, twice).lines.filter((line) => line.includes("can change without a new question"))).toHaveLength(1);
  });

  test("Lua templates cut at the last slash before the first ? and keep trying the text as written", () => {
    const w = work();
    const lib = join(w.root, "tpl");
    mkdirSync(lib);
    writeFileSync(join(lib, "one.js"), "1");
    const template = make(w, "user", { LUA_PATH: `${slash(lib)}/o?.lua` });
    const first = inspectItem(template, { projectRoot: w.project });
    expect(first.warnings).toEqual([]);
    expect(first.parts[`file ${slash(lib)}/one.js`]).toBeDefined();
    writeFileSync(join(lib, "one.js"), "2");
    expect(inspectItem(template, { projectRoot: w.project }).hash).not.toBe(first.hash);

    if (process.platform !== "win32") {
      const parent = join(w.root, "lua-parent");
      const odd = join(parent, "odd?name");
      mkdirSync(parent);
      mkdirSync(odd);
      writeFileSync(join(odd, "mod.js"), "module.exports = 1;\n");
      const oddItem = make(w, "user", { NODE_PATH: odd }, "hook");
      const before = inspectItem(oddItem, { projectRoot: w.project });
      expect(Object.keys(before.parts).some((key) => key.includes("odd?name") && key.startsWith("file "))).toBe(true);
      writeFileSync(join(odd, "mod.js"), "module.exports = 2;\n");
      expect(inspectItem(oddItem, { projectRoot: w.project }).hash).not.toBe(before.hash);
    }
  });

  test("network paths need a valid host and share and web addresses add no path", () => {
    const w = work();
    expect(isDeviceOrNetworkPath("//abc+d/ef==")).toBe(false);
    expect(isDeviceOrNetworkPath("\\\\host\\share")).toBe(true);
    expect(isDeviceOrNetworkPath("//host/share/file")).toBe(true);
    expect(isDeviceOrNetworkPath("\\\\host$/share")).toBe(true);
    expect(isDeviceOrNetworkPath("\\\\host%x/share")).toBe(false);
    for (const value of ["//abc+d/ef==", "//abc+d/ef==:other"]) {
      const item = make(w, "user", { API_KEY: value });
      const got = inspectItem(item, { projectRoot: w.project });
      const lines = cardFor(w, item).lines;
      expect(got.warnings.join("\n")).not.toContain("abc+d");
      expect(lines.join("\n")).not.toContain("abc+d");
    }
    const pipe = make(w, "user", { ODD_PATH: "\\\\.\\pipe\\x" });
    expect(cardFor(w, pipe).lines).toContain(`Warning: ${warningFor("variable ODD_PATH", "//./pipe/x")}`);
    const share = make(w, "user", { ODD_PATH: "\\\\no-such-host\\s\\x" });
    expect(cardFor(w, share).lines).toContain(`Warning: ${warningFor("variable ODD_PATH", "//no-such-host/s/x")}`);

    if (process.platform !== "win32") {
      const url = "postgres://user:pass@host/db";
      expect(envCandidates(url).paths.some((p) => p.includes("pass") || p.includes("host"))).toBe(false);
      const w2 = work();
      const a = join(w2.root, "a");
      const b = join(w2.root, "b");
      mkdirSync(a);
      mkdirSync(b);
      const env = { MY_DB: url, MY_LIST: `${a}:${url}:${b}` };
      const item = make(w2, "user", env);
      const got = inspectItem(item, { projectRoot: w2.project });
      expect(got.warnings).toEqual([warningFor("variable MY_LIST", slash(a)), warningFor("variable MY_LIST", slash(b))]);
      const lines = cardFor(w2, item).lines.join("\n");
      expect(lines).not.toContain("pass");
      expect(lines).not.toContain("postgres");
    }
  });

  test("colon lists and a FIFO are handled on Linux without hanging or leaking", () => {
    if (process.platform === "win32") return;
    const w = work();
    const libA = join(w.root, "colonA");
    const libB = join(w.root, "colonB");
    mkdirSync(libA);
    mkdirSync(libB);
    const listItem = make(w, "user", { MY_LIST: `${libA}:${libB}` });
    const got = inspectItem(listItem, { projectRoot: w.project });
    expect(got.warnings).toEqual([warningFor("variable MY_LIST", slash(libA)), warningFor("variable MY_LIST", slash(libB))]);
    const lines = cardFor(w, listItem).lines;
    expect(lines).toContain(`Warning: ${warningFor("variable MY_LIST", slash(libA))}`);
    expect(lines).toContain(`Warning: ${warningFor("variable MY_LIST", slash(libB))}`);

    const fifo = join(w.root, "pipe.fifo");
    const made = spawnSync("mkfifo", [fifo]);
    if (made.status === 0) {
      const fifoItem = make(w, "user", { MY_FIFO: fifo });
      const fifoSeen = inspectItem(fifoItem, { projectRoot: w.project });
      expect(fifoSeen.warnings).toEqual([warningFor("variable MY_FIFO", slash(fifo))]);
      expect(cardFor(w, fifoItem).lines).toContain(`Warning: ${warningFor("variable MY_FIFO", slash(fifo))}`);
      const projectFifo = make(w, "project", { MY_FIFO: fifo });
      const projectSeen = inspectItem(projectFifo, { projectRoot: w.project });
      expect(projectSeen.warnings).toEqual([warningFor("variable MY_FIFO", slash(fifo))]);
    }
  });

  test("secret-named variables and secret values hide the path label on the card, while other paths stay readable", () => {
    const w = work();
    const folder = join(w.root, "private-folder");
    mkdirSync(folder);
    const item = make(w, "user", { API_KEY: folder, MY_PLUGINS: folder });
    const got = inspectItem(item, { projectRoot: w.project });
    expect(got.parts[`not covered ${slash(folder)}`]).toBe("not covered");
    const lines = cardFor(w, item).lines;
    expect(lines).toContain(`Warning: variable MY_PLUGINS names ${slash(folder)}, which can change without a new question; list it under code to have it checked`);
    expect(lines).toContain("Warning: variable API_KEY names a path hidden here, which can change without a new question; list it under code to have it checked");

    const fakeKey = ["ghp_", "A".repeat(20)].join("");
    const keyPath = join(w.root, fakeKey);
    const fakeItem = make(w, "user", { MY_DATA: keyPath });
    const fakeLines = cardFor(w, fakeItem).lines;
    expect(fakeLines.join("\n")).not.toContain(fakeKey);
    expect(fakeLines).toContain("Warning: variable MY_DATA names a path hidden here, which can change without a new question; list it under code to have it checked");

    const approvals = new OutsideApprovals(w.state);
    const secretItem = make(w, "user", { API_KEY: folder });
    const now = inspectItem(secretItem, { projectRoot: w.project });
    const oldParts = { ...now.parts };
    delete oldParts[`not covered ${slash(folder)}`];
    const sorted: Record<string, string> = {};
    for (const key of Object.keys(oldParts).sort()) sorted[key] = oldParts[key]!;
    const oldHash = sha256Hex(JSON.stringify({ kind: "mcp-server", name: "forms", owner: "user", parts: sorted }));
    approvals.approve(secretItem, { ...now, hash: oldHash, parts: oldParts }, person);
    const changed = itemCard(secretItem, approvals, { projectRoot: w.project });
    expect(changed.state).toBe("changed");
    const line = changed.lines.find((entry) => entry.startsWith("Changed since your last yes:"))!;
    expect(line).toContain("not covered a path hidden here added");
    expect(line).not.toContain(slash(folder));
  });
});

describe("reference lookup by letter case", () => {
  test("an exact name wins over another letter case", () => {
    expect(fillReferences("${name}", { name: "exact", NAME: "upper" })).toBe("exact");
  });

  test.if(process.platform !== "win32")("outside Windows another letter case is not set", () => {
    expect(() => fillReferences("${NAME}", { name: "lower" })).toThrow("the variable NAME is not set");
  });

  test.if(process.platform === "win32")("Windows fills references by any letter case for variables, paths and HTTP headers", () => {
    const w = work();
    expect(fillReferences("${userprofile}", { USERPROFILE: "D:\\profile\\me" })).toBe("D:\\profile\\me");
    const headerItem = outsideItem(
      "mcp-server",
      "hdr",
      { url: "https://example.test/mcp", headers: { Authorization: "Bearer ${api_Key}" } },
      { layer: "user", definedIn: "config.json" },
    );
    expect(buildHeaders(headerItem, { API_KEY: "k1" }).headers["Authorization"]).toBe("Bearer k1");

    const home = join(base, `case-${++count}`);
    const lib = join(home, "lib");
    mkdirSync(lib, { recursive: true });
    writeFileSync(join(lib, "plugin.js"), "module.exports = 1;\n");
    const item = make(w, "user", { MY_LIB: "${userprofile}/lib" });
    const refEnv = { USERPROFILE: home };
    const got = inspectItem(item, { projectRoot: w.project, env: refEnv });
    expect(got.warnings).toEqual([warningFor("variable MY_LIB", "${userprofile}/lib")]);
    const lines = cardFor(w, item, refEnv).lines;
    expect(lines).toContain(`Warning: ${warningFor("variable MY_LIB", "${userprofile}/lib")}`);
    expect(lines.join("\n")).not.toContain(slash(home));

    const loader = make(w, "user", { NODE_PATH: "${path_list}" }, "hook");
    const listEnv = { PATH_LIST: `${lib};${join(lib, "plugin.js")}` };
    const seen = inspectItem(loader, { projectRoot: w.project, env: listEnv });
    expect(seen.warnings).toEqual(["variable NODE_PATH can load extra code or settings"]);
    expect(seen.parts["file ${path_list} (1)/plugin.js"]).toBeDefined();
  });
});
