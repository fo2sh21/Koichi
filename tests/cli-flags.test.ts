import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSingleFlag, withoutFlags } from "../src/core/cli-flags.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runCli } from "../src/runtime/cli.ts";
import { runClientsCommand, type ClientsIO } from "../src/runtime/clients-cmd.ts";
import { parseExecArgs } from "../src/runtime/exec/args.ts";
import { runOutsideCommand, type OutsideIO } from "../src/runtime/outside-cmd.ts";
import { parseTuiArgs } from "../src/runtime/tui-cmd.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-cli-flags-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const otherDir = join(base, "other");
  mkdirSync(root);
  mkdirSync(stateDir);
  mkdirSync(otherDir);
  return { base, root, stateDir, otherDir };
}

async function errorOf(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

function captureClients(): { out: string[]; err: string[]; io: ClientsIO } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } };
}

function captureOutside(): { out: string[]; err: string[]; io: OutsideIO } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), confirm: async () => false },
  };
}

describe("shared --state-dir and --project-root parser", () => {
  test("accepts space and equals forms, rejects duplicates and missing values", () => {
    expect(parseSingleFlag(["doctor", "--state-dir", "/a"], "--state-dir")).toEqual({ ok: true, value: "/a" });
    expect(parseSingleFlag(["doctor", "--state-dir=/a"], "--state-dir")).toEqual({ ok: true, value: "/a" });
    expect(parseSingleFlag(["doctor", "--project-root=/b"], "--project-root")).toEqual({ ok: true, value: "/b" });
    expect(parseSingleFlag(["doctor"], "--state-dir")).toEqual({ ok: true, value: undefined });
    expect(parseSingleFlag(["doctor", "--state-dir", "/a", "--state-dir", "/b"], "--state-dir").ok).toBe(false);
    expect(parseSingleFlag(["doctor", "--state-dir", "/a", "--state-dir=/b"], "--state-dir").ok).toBe(false);
    expect(parseSingleFlag(["doctor", "--state-dir=/a", "--state-dir=/b"], "--state-dir").ok).toBe(false);
    expect(parseSingleFlag(["doctor", "--state-dir"], "--state-dir").ok).toBe(false);
    expect(parseSingleFlag(["doctor", "--state-dir="], "--state-dir").ok).toBe(false);
    expect(parseSingleFlag(["doctor", "--state-dir", "--json"], "--state-dir").ok).toBe(false);
    expect(parseSingleFlag(["doctor", "--", "--state-dir", "/a"], "--state-dir")).toEqual({ ok: true, value: undefined });
    expect(withoutFlags(["list", "--state-dir=/a", "--project-root", "/b", "--json"], ["--state-dir", "--project-root"])).toEqual([
      "list",
      "--json",
    ]);
  });

  test("runCli honors --state-dir= and rejects duplicate or missing --state-dir / --project-root", async () => {
    const { stateDir, otherDir, root } = scratch();
    const eqErr = await errorOf(runCli(["doctor", `--state-dir=${otherDir}`]));
    expect(eqErr?.message).toContain(otherDir);

    const dupState = await errorOf(runCli(["doctor", "--state-dir", stateDir, "--state-dir", otherDir]));
    expect(dupState?.message).toContain("once");

    const dupStateMix = await errorOf(runCli(["doctor", "--state-dir", stateDir, `--state-dir=${otherDir}`]));
    expect(dupStateMix?.message).toContain("once");

    const missState = await errorOf(runCli(["doctor", "--state-dir"]));
    expect(missState?.message).toContain("missing value");

    const emptyState = await errorOf(runCli(["doctor", "--state-dir="]));
    expect(emptyState?.message).toContain("missing value");

    const dupRoot = await errorOf(runCli(["doctor", `--state-dir=${otherDir}`, "--project-root", root, `--project-root=${otherDir}`]));
    expect(dupRoot?.message).toContain("once");

    const missRoot = await errorOf(runCli(["doctor", `--state-dir=${otherDir}`, "--project-root"]));
    expect(missRoot?.message).toContain("missing value");
  });

  test("clients-cmd and outside-cmd reject duplicate and missing dir flags and accept equals syntax", async () => {
    const { stateDir, otherDir, root } = scratch();
    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir: otherDir,
      db,
      pollMs: 10,
      outsideItems: () => [],
    });
    try {
      const cDup = captureClients();
      expect((await runClientsCommand(["list", "--state-dir", stateDir, "--state-dir", otherDir], { io: cDup.io })).exitCode).toBe(3);
      expect(cDup.err.join("")).toContain("once");

      const cMiss = captureClients();
      expect((await runClientsCommand(["list", "--state-dir="], { io: cMiss.io })).exitCode).toBe(3);
      expect(cMiss.err.join("")).toContain("missing value");

      const cEq = captureClients();
      expect((await runClientsCommand(["list", `--state-dir=${otherDir}`], { io: cEq.io })).exitCode).toBe(0);

      const oDup = captureOutside();
      expect(
        (await runOutsideCommand(["list", "--state-dir", stateDir, `--state-dir=${otherDir}`], { projectRoot: root, io: oDup.io })).exitCode,
      ).toBe(3);
      expect(oDup.err.join("")).toContain("once");

      const oMiss = captureOutside();
      expect((await runOutsideCommand(["list", "--project-root"], { stateDir: otherDir, projectRoot: root, io: oMiss.io })).exitCode).toBe(3);
      expect(oMiss.err.join("")).toContain("missing value");

      const oEq = await runCli(["outside", "list", `--state-dir=${otherDir}`, `--project-root=${root}`]);
      expect(oEq.exitCode).toBe(0);
    } finally {
      await daemon.close();
      db.close();
    }
  });

  test("guard denies duplicate or missing --state-dir and allows a single different --state-dir", () => {
    const { stateDir, otherDir, root } = scratch();
    const ctx = { stateDir, cwdAbs: root };
    const cli = join(import.meta.dir, "..", "src", "runtime", "cli.ts");

    expect(channelDenyReason(["bun", cli, "outside", "approve", "mcp-server", "docs", "--state-dir", stateDir, "--state-dir", otherDir], ctx)).not.toBeNull();
    expect(channelDenyReason(["bun", cli, "outside", "approve", "mcp-server", "docs", "--state-dir", otherDir, `--state-dir=${stateDir}`], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir"], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir="], ctx)).not.toBeNull();
    expect(channelDenyReason(["koichi", "doctor", "--state-dir", "--json"], ctx)).not.toBeNull();
    expect(channelDenyReason(["bun", cli, "doctor", "--", "--state-dir", otherDir], ctx)).not.toBeNull();

    expect(channelDenyReason(["koichi", "doctor", "--state-dir", otherDir], ctx)).toBeNull();
    expect(channelDenyReason(["bun", cli, "doctor", `--state-dir=${otherDir}`], ctx)).toBeNull();
  });

  test("exec and tui reject --flag as a space-form value, empty values, and repeated dir flags", () => {
    const { otherDir, stateDir, root } = scratch();
    expect(() => parseExecArgs(["--model", `--state-dir=${otherDir}`, "hi"])).toThrow("missing value for --model");
    expect(() => parseExecArgs(["--model", "", "hi"])).toThrow("missing value for --model");
    expect(() => parseExecArgs(["--mode", "--json", "hi"])).toThrow("missing value for --mode");
    expect(() => parseExecArgs(["--state-dir", stateDir, "--state-dir", otherDir, "hi"])).toThrow("once");
    expect(() => parseExecArgs(["--state-dir", stateDir, `--state-dir=${otherDir}`, "hi"])).toThrow("once");
    expect(() => parseExecArgs(["--project-root", root, `--project-root=${otherDir}`, "hi"])).toThrow("once");
    expect(() => parseExecArgs(["--state-dir=", "hi"])).toThrow("missing value for --state-dir");
    expect(parseExecArgs(["--model", "m", `--state-dir=${otherDir}`, `--project-root=${root}`, "hi"]).stateDir).toBe(otherDir);

    const dashPrompt = parseExecArgs(["--mode", "plan", "--state-dir", otherDir, "--", "--explain what this flag does"]);
    expect(dashPrompt.prompt).toBe("--explain what this flag does");
    expect(dashPrompt.mode).toBe("plan");
    expect(dashPrompt.stateDir).toBe(otherDir);
    expect(parseExecArgs(["--", "--json"]).prompt).toBe("--json");
    expect(parseExecArgs(["--", "--json"]).json).toBe(false);
    expect(() => parseExecArgs(["--", "one", "two"])).toThrow("usage:");
    expect(() => parseExecArgs(["--", "--mode", "plan"])).toThrow("usage:");

    expect(() => parseTuiArgs(["--model", `--state-dir=${otherDir}`])).toThrow("missing value for --model");
    expect(() => parseTuiArgs(["--title", ""])).toThrow("missing value for --title");
    expect(() => parseTuiArgs(["--session", "--continue"])).toThrow("missing value for --session");
    expect(() => parseTuiArgs(["--state-dir", stateDir, "--state-dir", otherDir])).toThrow("once");
    expect(() => parseTuiArgs(["--project-root", root, `--project-root=${otherDir}`])).toThrow("once");
    expect(() => parseTuiArgs(["--state-dir="])).toThrow("missing value for --state-dir");
    expect(parseTuiArgs(["--model", "m", `--state-dir=${otherDir}`, `--project-root=${root}`]).stateDir).toBe(otherDir);
  });
});
