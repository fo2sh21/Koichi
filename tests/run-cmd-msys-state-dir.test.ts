import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapMsysWinPath } from "../src/tools/path-policy.ts";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-m-msys-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const otherDir = join(base, "other-state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  return { root, stateDir, otherDir };
}

function msysOf(p: string): string {
  return p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/");
}

function deny(command: string, ctx: { stateDir: string; cwdAbs: string }): string | null {
  const parsed = parseCommand(command);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return null;
  let last: string | null = null;
  for (const stage of parsed.chain.stages) {
    last = channelDenyReason(stage.argv, ctx);
    if (last !== null) return last;
  }
  return last;
}

describe("run_cmd state-dir guard understands MSYS paths on Windows", () => {
  test.if(process.platform === "win32")("refuses the live state dir in direct and shell-wrapped MSYS spellings", () => {
    const { root, stateDir, otherDir } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    const live = msysOf(stateDir);
    const other = msysOf(otherDir);
    for (const command of [
      `koichi trust --state-dir ${live}`,
      `koichi trust --state-dir=${live}`,
      `koichi trust --state-dir ${live}/.`,
      `sh -c "koichi trust --state-dir ${live}"`,
      `bash -c "koichi trust --state-dir=${live}"`,
      `env koichi trust --state-dir ${live}`,
      `bun src/runtime/cli.ts doctor --state-dir ${live}`,
      `cmd /c "koichi trust --state-dir ${live}"`,
    ]) {
      expect([command, deny(command, ctx)]).toEqual([command, expect.stringContaining("--state-dir")]);
    }
    for (const command of [
      `koichi trust --state-dir ${other}`,
      `sh -c "koichi trust --state-dir ${other}"`,
      `env koichi trust --state-dir ${other}`,
    ]) {
      expect([command, deny(command, ctx)]).toEqual([command, null]);
    }
  });

  test.if(process.platform !== "win32")("keeps /c/x an ordinary path on Linux", () => {
    const { root, stateDir } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    expect(mapMsysWinPath("/c/x")).toBe("/c/x");
    expect(channelDenyReason(["koichi", "trust", "--state-dir", "/c/x"], ctx)).toBeNull();
    expect(channelDenyReason(["sh", "-c", "koichi trust --state-dir /c/x"], ctx)).toBeNull();
    expect(channelDenyReason(["koichi", "trust", "--state-dir", stateDir], ctx)).not.toBeNull();
  });
});
