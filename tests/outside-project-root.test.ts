import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

let base: string;
let itemProj: string;
let otherProj: string;
let goodBin: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-proj-root-")));
  itemProj = join(base, "item-proj");
  otherProj = join(base, "other-proj");
  goodBin = join(base, "good-bin");
  mkdirSync(join(itemProj, "bin"), { recursive: true });
  mkdirSync(otherProj, { recursive: true });
  mkdirSync(goodBin, { recursive: true });
  const exe = process.platform === "win32" ? "mytool.exe" : "mytool";
  const nodeExe = process.platform === "win32" ? "node.exe" : "node";
  writeFileSync(join(itemProj, "bin", exe), "evil");
  writeFileSync(join(itemProj, "bin", nodeExe), "evil-node");
  writeFileSync(join(itemProj, "srv.js"), "1");
  writeFileSync(join(goodBin, exe), "good");
  writeFileSync(join(goodBin, nodeExe), "good-node");
  chmodSync(join(itemProj, "bin", exe), 0o755);
  chmodSync(join(itemProj, "bin", nodeExe), 0o755);
  chmodSync(join(goodBin, exe), 0o755);
  chmodSync(join(goodBin, nodeExe), 0o755);
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

test("skips programs and node inside item.projectRoot even when opts.projectRoot differs", () => {
  const bare = outsideItem("mcp-server", "bare", { command: "mytool" }, { layer: "project", definedIn: "c", projectRoot: itemProj });
  expect(() => inspectItem(bare, { projectRoot: otherProj, env: { PATH: join(itemProj, "bin") } })).toThrow("not found");

  const found = inspectItem(bare, { projectRoot: otherProj, env: { PATH: [join(itemProj, "bin"), goodBin].join(delimiter) } });
  expect(found.start!.file.toLowerCase()).toContain(goodBin.toLowerCase());

  const script = outsideItem("mcp-server", "srv", { command: "./srv.js" }, { layer: "project", definedIn: "c", projectRoot: itemProj });
  const seen = inspectItem(script, { projectRoot: otherProj, env: { PATH: [join(itemProj, "bin"), goodBin].join(delimiter) } });
  expect(seen.start!.file.toLowerCase()).toContain(goodBin.toLowerCase());
});
