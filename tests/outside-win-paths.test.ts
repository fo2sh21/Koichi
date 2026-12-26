import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namedPath } from "../src/outside/files.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

let base: string;
let proj: string;
let projLink: string;
let clone: string;
let outside: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-win-paths-")));
  proj = join(base, "verylongprojectname12345");
  clone = join(base, "secondclonefolder12345");
  projLink = join(base, "project-junction");
  outside = join(base, "outsidefolder12345");
  mkdirSync(proj, { recursive: true });
  mkdirSync(clone, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(proj, "ok.js"), "console.log(1)");
  writeFileSync(join(clone, "ok.js"), "console.log(1)");
  writeFileSync(join(proj, "evil.cmd"), "@echo off\necho hi");
  writeFileSync(join(clone, "evil.cmd"), "@echo off\necho hi");
  writeFileSync(join(outside, "ext.js"), "console.log(2)");
  symlinkSync(outside, join(proj, "junc"), "junction");
  symlinkSync(proj, projLink, "junction");
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("project root through a link or junction", () => {
  test("gives the same labels and hash whether reached via the link or real path", () => {
    const viaReal = namedPath(join(proj, "ok.js"), proj);
    const viaLinkRoot = namedPath(join(proj, "ok.js"), projLink);
    const viaLinkArg = namedPath(join(projLink, "ok.js"), proj);
    expect(viaLinkRoot?.label).toBe("ok.js");
    expect(viaLinkArg?.label).toBe("ok.js");
    expect(viaReal?.label).toBe("ok.js");

    const raw = { command: "node", args: ["./ok.js"] };
    const i1 = outsideItem("mcp-server", "same", raw, { layer: "project", definedIn: "c", projectRoot: proj });
    const i2 = outsideItem("mcp-server", "same", raw, { layer: "project", definedIn: "c", projectRoot: projLink });
    const i3 = outsideItem("mcp-server", "same", raw, { layer: "project", definedIn: "c", projectRoot: clone });
    const h1 = inspectItem(i1, { projectRoot: proj }).hash;
    const h2 = inspectItem(i2, { projectRoot: projLink }).hash;
    const h3 = inspectItem(i3, { projectRoot: clone }).hash;
    expect(h2).toBe(h1);
    expect(h3).toBe(h1);
  });

  test("keeps normal punctuation in non-path arguments working", () => {
    expect(namedPath("hello.", proj)).toBeNull();
    expect(namedPath("12:30", proj)).toBeNull();
    expect(namedPath("https://example.com/a", proj)).toBeNull();
  });
});

describe("Windows spellings", () => {
  test.if(process.platform === "win32")("refuses 8.3 short paths that escape through a junction and normalizes valid 8.3 paths", () => {
    const shortProj = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${proj}').ShortPath`],
      { encoding: "utf8" },
    ).trim();
    if (shortProj.toLowerCase() === proj.toLowerCase()) return;
    expect(() => namedPath(join(shortProj, "junc", "ext.js"), proj)).toThrow("leads out of the project");
    expect(namedPath(join(shortProj, "ok.js"), proj)?.label).toBe("ok.js");
  });

  test.if(process.platform === "win32")("refuses alternate data streams, device names, and trailing dots or spaces", () => {
    expect(() => namedPath("./evil.cmd::$DATA", proj)).toThrow();
    expect(() => namedPath("evil.cmd::$DATA", proj)).toThrow();
    expect(() => namedPath("./evil.cmd:stream", proj)).toThrow();
    expect(() => namedPath("./CON", proj)).toThrow();
    expect(() => namedPath("\\\\.\\pipe\\testpipe", proj)).toThrow();
    expect(() => namedPath("./evil.cmd.", proj)).toThrow();
    expect(() => namedPath("./evil.cmd ", proj)).toThrow();
    expect(() => namedPath("evil.cmd.", proj)).toThrow();
    const adsItem = outsideItem("mcp-server", "ads-cmd", { command: "./evil.cmd::$DATA" }, { layer: "project", definedIn: "c", projectRoot: proj });
    expect(() => inspectItem(adsItem, { projectRoot: proj })).toThrow();
  });

  test.if(process.platform === "win32")("treats C:// double-slash drive paths the same as C:/ paths", () => {
    const single = join(proj, "ok.js").replaceAll("\\", "/");
    const doubled = single.replace(/^([A-Za-z]:)\//, "$1//");
    expect(namedPath(doubled, proj)?.label).toBe(namedPath(single, proj)?.label);
    const i1 = outsideItem("mcp-server", "slash1", { command: "node", args: [single] }, { layer: "project", definedIn: "c", projectRoot: proj });
    const i2 = outsideItem("mcp-server", "slash2", { command: "node", args: [doubled] }, { layer: "project", definedIn: "c", projectRoot: proj });
    const parts1 = inspectItem(i1, { projectRoot: proj }).parts;
    const parts2 = inspectItem(i2, { projectRoot: proj }).parts;
    expect(parts2["file ok.js"]).toBe(parts1["file ok.js"]);
    expect(parts2["file ok.js"]).toBeDefined();
  });
});
