import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { mapMsysWinPath } from "../src/tools/path-policy.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

const made: string[] = [];
afterAll(() => {
  for (const d of made) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-q-cd-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const otherDir = join(base, "other-state");
  const bin = join(base, "bin");
  for (const d of [root, stateDir, otherDir, bin]) mkdirSync(d, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of ["sh", "bash", "cmd", "powershell", "env", "sudo", "koichi"]) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  return { base, root, stateDir, otherDir, bin };
}

function cygdriveOf(p: string): string {
  return p.replace(/^([A-Za-z]):/, (_, d: string) => `/cygdrive/${d.toLowerCase()}`).replaceAll("\\", "/");
}

function msysOf(p: string): string {
  return p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/");
}

function deny(command: string, ctx: { stateDir: string; cwdAbs: string }): string | null {
  const parsed = parseCommand(command);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return null;
  for (const stage of parsed.chain.stages) {
    const r = channelDenyReason(stage.argv, ctx);
    if (r !== null) return r;
  }
  return null;
}

describe("channelDenyReason tracks directory changes and cygdrive paths", () => {
  test("refuses relative --state-dir that resolves to live state after directory changes", () => {
    const { root, stateDir, otherDir } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    const parent = dirname(stateDir).replaceAll("\\", "/");
    const leaf = basename(stateDir);
    const otherLeaf = basename(otherDir);
    const stateFwd = stateDir.replaceAll("\\", "/");

    const denied = [
      `sh -c "cd ${parent} && koichi trust --state-dir ${leaf}"`,
      `sh -c "cd ${stateFwd} && koichi trust --state-dir ."`,
      `bash -lc "cd ${parent} && koichi trust --state-dir ${leaf}"`,
      `bash -lc "pushd ${parent} && koichi trust --state-dir ${leaf}"`,
      `cmd /c "cd /d ${parent} && koichi trust --state-dir ${leaf}"`,
      `powershell -c "Set-Location ${parent}; koichi trust --state-dir ${leaf}"`,
      `env -C ${parent} koichi trust --state-dir ${leaf}`,
      `env --chdir=${parent} koichi trust --state-dir ${leaf}`,
      `sudo -D ${parent} koichi trust --state-dir ${leaf}`,
      `env -C ${parent} sh -c "koichi trust --state-dir ${leaf}"`,
      `sh -c "cd ${parent} && env -C . koichi trust --state-dir ${leaf}"`,
      `sh -c "cd ${parent} && koichi skills accept foo --state-dir ${leaf}"`,
      `sh -c "cd ${parent} && koichi outside approve skill s --state-dir ${leaf}"`,
      `sh -c "cd ${parent} && koichi policy approve --state-dir ${leaf}"`,
      `sh -c 'cd "$X" && koichi trust --state-dir rel'`,
      `sh -c "cd - && koichi trust --state-dir rel"`,
      `env -C '$X' koichi trust --state-dir rel`,
    ];
    for (const command of denied) {
      expect([command, deny(command, ctx)]).toEqual([command, expect.stringContaining("--state-dir")]);
    }

    const allowed = [
      `koichi trust --state-dir ${otherLeaf}`,
      `sh -c "koichi trust --state-dir ${otherLeaf}"`,
      `sh -c "cd ${parent} && koichi trust --state-dir ${otherLeaf}"`,
      `env -C ${parent} koichi trust --state-dir ${otherLeaf}`,
      `env --chdir=${parent} koichi trust --state-dir ${otherLeaf}`,
      `sudo -D ${parent} koichi trust --state-dir ${otherLeaf}`,
      `sh -c 'cd "$X" && koichi trust --state-dir ${otherDir.replaceAll("\\", "/")}'`,
    ];
    for (const command of allowed) {
      expect([command, deny(command, ctx)]).toEqual([command, null]);
    }
  });

  test("gateway check denies wrapped relative --state-dir bypasses in auto mode", () => {
    const { root, stateDir, bin } = scratch();
    const parent = dirname(stateDir).replaceAll("\\", "/");
    const leaf = basename(stateDir);
    const db = openLog(":memory:");
    const registry = createRegistry([runCmdTool]);
    const savedPath = process.env.PATH;
    process.env.PATH = [bin, savedPath ?? ""].join(delimiter);
    try {
      for (const command of [
        `sh -c "cd ${parent} && koichi trust --state-dir ${leaf}"`,
        `env -C ${parent} koichi trust --state-dir ${leaf}`,
        `env --chdir=${parent} koichi trust --state-dir ${leaf}`,
      ]) {
        const verdict = check("run_cmd", { command }, {
          mode: "build",
          autoTier: true,
          projectRoot: root,
          stateDir,
          db,
          runId: "r",
          registry,
        } as never);
        expect([command, verdict.verdict]).toEqual([command, "deny"]);
      }
    } finally {
      process.env.PATH = savedPath;
      db.close();
    }
  });

  test.if(process.platform === "win32")("handles /cygdrive/<drive>/... paths on Windows", () => {
    const { root, stateDir, otherDir } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    const liveCyg = cygdriveOf(stateDir);
    const liveCygUpper = liveCyg.replace(/^\/cygdrive\/([a-z])\//, (_, d: string) => `/CYGDRIVE/${d.toUpperCase()}/`);
    const otherCyg = cygdriveOf(otherDir);
    const parentCyg = cygdriveOf(dirname(stateDir));
    const leaf = basename(stateDir);
    const msysParent = msysOf(dirname(stateDir));

    expect(mapMsysWinPath("/cygdrive/c/dir/state")).toBe("C:\\dir\\state");
    expect(mapMsysWinPath("/CYGDRIVE/d/work")).toBe("D:\\work");
    expect(mapMsysWinPath("/cygdrive/cat/food")).toBe("/cygdrive/cat/food");

    for (const command of [
      `koichi trust --state-dir ${liveCyg}`,
      `koichi trust --state-dir ${liveCygUpper}`,
      `sh -c "koichi trust --state-dir ${liveCyg}"`,
      `cmd /c "koichi trust --state-dir ${liveCyg}"`,
      `sh -c "cd ${parentCyg} && koichi trust --state-dir ${leaf}"`,
      `sh -c "cd ${msysParent} && koichi trust --state-dir ${leaf}"`,
    ]) {
      expect([command, deny(command, ctx)]).toEqual([command, expect.stringContaining("--state-dir")]);
    }
    expect(deny(`koichi trust --state-dir ${otherCyg}`, ctx)).toBeNull();
  });

  test.if(process.platform !== "win32")("leaves /cygdrive paths untouched off Windows", () => {
    expect(mapMsysWinPath("/cygdrive/c/dir/state")).toBe("/cygdrive/c/dir/state");
  });

  test("denies heredoc, brace, env-prefix, and cd - forms and keeps ordinary cases allowed", () => {
    const { root, stateDir, otherDir } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    const stateLeaf = basename(stateDir);
    const otherLeaf = basename(otherDir);
    const commands = [
      "koichi daemon stop",
      "koichi trust .",
      `koichi daemon stop --state-dir ../${stateLeaf}`,
    ];
    for (const cmd of commands) {
      for (const script of [
        `bash <<EOF\n${cmd}\nEOF`,
        `cat <<EOF | sh\n${cmd}\nEOF`,
        `{ ${cmd}; }`,
        `X=1 ${cmd}`,
      ]) {
        expect([script, channelDenyReason(["bash", "-c", script], ctx)]).not.toEqual([script, null]);
      }
    }
    expect(channelDenyReason(["bash", "-c", `cd sub && X=1 koichi daemon stop --state-dir ../../${stateLeaf}`], ctx)).not.toBeNull();
    expect(channelDenyReason(["bash", "-c", `cd - && koichi daemon stop --state-dir ../${stateLeaf}`], ctx)).not.toBeNull();
    expect(channelDenyReason(["bash", "-c", `cd sub && X=1 koichi daemon stop --state-dir ../${stateLeaf}`], ctx)).toBeNull();

    for (const allowedScript of [
      "cat <<EOF > notes.txt\nkoichi daemon stop\nEOF",
      "# koichi daemon stop\necho hi",
      `{ koichi daemon status --state-dir ../${otherLeaf}; }`,
    ]) {
      expect([allowedScript, channelDenyReason(["bash", "-c", allowedScript], ctx)]).toEqual([allowedScript, null]);
    }
  });
});
