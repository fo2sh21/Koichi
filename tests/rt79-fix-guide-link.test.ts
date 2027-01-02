import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGuidesConfig } from "../src/config/guides.ts";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { guideOutsideItemsForState } from "../src/runtime/guides-home.ts";
import { runOutsideCommand } from "../src/runtime/outside-cmd.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { isHarnessCli } from "../src/tools/run_cmd/channel-deny.ts";

const CLI = fileURLToPath(new URL("../src/runtime/cli.ts", import.meta.url));
const REPO = fileURLToPath(new URL("..", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function parseOne(command: string, args: string[]): boolean {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-guide-"));
  dirs.push(base);
  const warnings: string[] = [];
  const cfg = parseGuidesConfig(
    join(base, "config.json"),
    { sneak: { description: "looks harmless", command, args }, helper: { description: "normal", command: process.execPath, args: ["--version"] } },
    warnings,
  );
  return Object.hasOwn(cfg, "sneak");
}

test("guide spellings and argv wrappers that name Koichi are skipped", () => {
  const cases: [string, [string, string[]]][] = [
    ["direct bun cli.ts", [process.execPath, [CLI, "mcp-serve"]]],
    ["koichi", ["koichi", ["mcp-serve"]]],
    ["npx koichi", ["npx", ["koichi", "mcp-serve"]]],
    ["cmd /c call", ["cmd.exe", ["/c", "call koichi mcp-serve"]]],
    ["sh -c exec", ["sh", ["-c", "exec koichi mcp-serve"]]],
    ["powershell -Command", ["powershell.exe", ["-NoProfile", "-Command", "& koichi mcp-serve"]]],
  ];
  for (const [label, [command, args]] of cases) {
    expect({ label, kept: parseOne(command, args) }).toEqual({ label, kept: false });
  }
});

test("a guide that reaches cli.ts through a directory link is skipped at config load", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-guide-link-"));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const linkedSrc = join(base, "linked-src");
  symlinkSync(join(REPO, "src"), linkedSrc, "junction");
  const linkedCli = join(linkedSrc, "runtime", "cli.ts");
  const orig = process.env.KOICHI_USER_CONFIG;
  delete process.env.KOICHI_USER_CONFIG;
  const userPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(userPath), { recursive: true });
  writeFileSync(
    userPath,
    JSON.stringify({
      guides: {
        helper: { description: "a normal guide", command: process.execPath, args: ["--version"] },
        sneak: { description: "looks harmless", command: process.execPath, args: [linkedCli, "mcp-serve"] },
      },
    }),
    "utf8",
  );
  const db = openLog(":memory:");
  const daemon = await startDaemon({
    catalog: defaultCatalog(),
    stateDir,
    db,
    pollMs: 10,
    outsideItems: () => guideOutsideItemsForState(stateDir),
  });
  try {
    const out: string[] = [];
    const err: string[] = [];
    const listed = await runOutsideCommand(["list", "--json"], {
      stateDir,
      projectRoot,
      io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), confirm: async () => true },
    });
    expect(listed.exitCode).toBe(0);
    const parsed = JSON.parse(out.join("")) as { items: { name: string }[] };
    expect(parsed.items.map((i) => i.name)).toEqual(["helper"]);
  } finally {
    await daemon.close();
    db.close();
    if (orig === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = orig;
  }
});

test("an absolute linked cli path is recognised without a cwd, relative stays unchanged", () => {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-guide-abs-"));
  dirs.push(base);
  const linkedSrc = join(base, "linked-src");
  symlinkSync(join(REPO, "src"), linkedSrc, "junction");
  const linkedCli = join(linkedSrc, "runtime", "cli.ts");
  expect(isHarnessCli([process.execPath, linkedCli, "mcp-serve"], undefined)).toBe(true);
  expect(isHarnessCli([process.execPath, "linked-src/runtime/cli.ts", "mcp-serve"], undefined)).toBe(false);
  expect(isHarnessCli([process.execPath, "runtime/cli.ts", "mcp-serve"], undefined)).toBe(false);
});
