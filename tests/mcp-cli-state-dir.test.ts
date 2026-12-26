import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";

const dirs: string[] = [];
const saved = {
  userConfig: process.env.KOICHI_USER_CONFIG,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
};

afterEach(() => {
  for (const [key, value] of [
    ["KOICHI_USER_CONFIG", saved.userConfig],
    ["HOME", saved.home],
    ["USERPROFILE", saved.userProfile],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("koichi mcp config lookup", () => {
  test("reads the user config next to --state-dir like the runtime does", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-cli-state-dir-")));
    dirs.push(base);
    const stateDir = join(base, "state");
    const projectRoot = join(base, "project");
    const homeDir = join(base, "home");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
    mkdirSync(join(homeDir, ".koichi"), { recursive: true });
    const serverProgram = join(base, "never-started");
    writeFileSync(serverProgram, "not run by cli\n");
    delete process.env.KOICHI_USER_CONFIG;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;

    writeFileSync(join(base, "config.json"), JSON.stringify({ mcp: { servers: { fromstate: { command: serverProgram, args: [] } } } }));
    writeFileSync(join(homeDir, ".koichi", "config.json"), JSON.stringify({ mcp: { servers: { fromhome: { command: serverProgram, args: [] } } } }));

    const out: string[] = [];
    const err: string[] = [];
    const io: McpCommandIO = {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      interactive: false,
      confirm: async () => false,
    };
    const res = await runMcpCommand(["list", "--state-dir", stateDir, "--project-root", projectRoot], {
      stateDir,
      projectRoot,
      io,
    });
    expect(res.exitCode).toBe(0);
    const text = out.join("");
    expect(text).toContain("mcp server fromstate");
    expect(text).not.toContain("fromhome");
    expect(err.join("")).toBe("");
  });
});
