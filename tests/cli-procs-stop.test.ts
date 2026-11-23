import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { runCli } from "../src/runtime/cli.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("cli procs stop", () => {
  test("stops a detached process and logs process.stopped before the db closes", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-cli-procs-")));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "tick.mjs"), "setInterval(() => {}, 1000);\n");
    const runId = "cli-procs-stop";
    const db = openLog(join(stateDir, "harness.db"));
    startRun(db, runId);
    db.close();

    const started = (await runCmdTool.run(
      { command: "node tick.mjs", background: "detached" },
      { projectRoot: root, runId, stateDir },
    )) as unknown as { handle: string; pid: number };

    const res = await runCli(["procs", "stop", started.handle, "--state-dir", stateDir, "--project-root", root]);
    expect(res.output).toEqual(expect.objectContaining({ handle: started.handle, stopped: true }));
    expect(res.exitCode).toBe(0);
    expect(isPidAlive(started.pid)).toBe(false);

    const check = openLog(join(stateDir, "harness.db"));
    try {
      expect(readRun(check, runId).filter((e) => e.kind === "process.stopped")).toHaveLength(1);
    } finally {
      check.close();
    }
  });
});
