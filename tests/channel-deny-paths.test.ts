import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-chpath-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "koichi-live-state-directory");
  const otherDir = join(base, "other-state");
  mkdirSync(root);
  mkdirSync(stateDir);
  mkdirSync(otherDir);
  return { base, root, stateDir, otherDir };
}

describe("channel-deny same-folder canonicalization", () => {
  test("denies trailing dot, trailing space, device prefix, and symlink/junction to live state dir", () => {
    const { base, root, stateDir, otherDir } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    const link = join(base, "state-link");
    symlinkSync(stateDir, link, process.platform === "win32" ? "junction" : "dir");

    expect(channelDenyReason(["koichi", "doctor", "--state-dir", `${stateDir}.`], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", `${stateDir} `], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", link], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", join(link, "nested", "..")], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", `\\\\?\\${stateDir}`], ctx)).not.toBeNull();

    // Non-existent child of a symlink/junction to live dir is still separate; non-existent stateDir elsewhere is allowed.
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", otherDir], ctx)).toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", join(otherDir, "does-not-exist")], ctx)).toBeNull();
  });

  test.if(process.platform === "win32")("on Windows ignores letter case, 8.3 short names, and rejects ADS / drive-relative spellings", () => {
    const { root, stateDir, otherDir } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", stateDir.toUpperCase()], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", `${stateDir}:stream`], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", "C:relative"], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", otherDir.toUpperCase()], ctx)).toBeNull();
    const shortRes = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${stateDir}") do @echo %~sI`], { encoding: "utf8" });
    const shortPath = (shortRes.stdout ?? "").trim();
    if (shortPath && shortPath.toLowerCase() !== stateDir.toLowerCase()) {
      expect(channelDenyReason(["koichi", "doctor", "--state-dir", shortPath], ctx)).not.toBeNull();
      expect(channelDenyReason(["koichi", "doctor", "--state-dir", join(shortPath, "sub", "..")], ctx)).not.toBeNull();
    }
  });

  test.if(process.platform !== "win32")("on Linux letter case distinguishes folders", () => {
    const { root, stateDir } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", stateDir.toUpperCase()], ctx)).toBeNull();
  });
});
