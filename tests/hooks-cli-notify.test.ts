import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { runCli } from "../src/runtime/cli.ts";
import { openEngineHooksForProject, runWithHooksCleanup, sendCliOutcomeNotify } from "../src/runtime/hooks-home.ts";

const humanAdmin = {
  clientId: "h1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin"] as Scope[],
  projects: [] as string[],
};

const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-cli-notify-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { base, stateDir, projectRoot };
}

function setupNotify(stateDir: string, projectRoot: string, logFile: string, on = ["settled", "failed", "question"]) {
  const script = join(stateDir, "notify.mjs");
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(logFile)}, readFileSync(0, "utf8").trim() + "\\n");\n`,
    "utf8",
  );
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify({
      hooks: {
        "cli-note": { job: "notify", command: process.execPath, args: [script], on, timeoutSeconds: 5 },
      },
    }),
    "utf8",
  );
  const approvals = new OutsideApprovals(stateDir);
  const def = readHookConfig({ projectRoot, stateDir })!.hooks[0]!;
  approvals.approve(def.item, inspectItem(def.item, { projectRoot }), humanAdmin);
}

function readEvents(logFile: string): Record<string, unknown>[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("CLI run and resume notify hooks", () => {
  test("runCli run sends settled notify before closing the hook launcher", async () => {
    const { base, stateDir, projectRoot } = makeDirs();
    const ext = join(base, "ext");
    mkdirSync(ext, { recursive: true });
    const logFile = join(stateDir, "run-notify.jsonl");
    setupNotify(stateDir, projectRoot, logFile);
    const manifestPath = join(base, "manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify(buildDirectGraph({ id: "cli-run-ok", tool: "write_file", args: { path: join(ext, "out.txt"), content: "ok" } })),
      "utf8",
    );
    const res = await runCli([
      "run",
      manifestPath,
      "--run-id",
      "cli-run-1",
      "--always-allow",
      "--db",
      join(base, "runs.db"),
      "--state-dir",
      stateDir,
      "--project-root",
      projectRoot,
      "--allowed-roots",
      ext,
    ]);
    expect(res.exitCode).toBe(0);
    const events = readEvents(logFile);
    expect(events.map((e) => e["event"])).toEqual(["settled"]);
    expect(events[0]!["session"]).toBe("cli-run-1");
  });

  test("runCli resume sends settled notify before closing the hook launcher", async () => {
    const { base, stateDir, projectRoot } = makeDirs();
    const ext = join(base, "ext");
    mkdirSync(ext, { recursive: true });
    const logFile = join(stateDir, "resume-notify.jsonl");
    setupNotify(stateDir, projectRoot, logFile);
    const manifestPath = join(base, "pause-manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify(buildDirectGraph({ id: "cli-pause-resume", tool: "write_file", args: { path: join(ext, "out.txt"), content: "ok" } })),
      "utf8",
    );
    const common = ["--db", join(base, "runs.db"), "--state-dir", stateDir, "--project-root", projectRoot, "--allowed-roots", ext];
    const first = await runCli(["run", manifestPath, "--run-id", "cli-res-1", "--approve-plan", ...common]);
    expect(first.exitCode).toBe(0);
    expect(readEvents(logFile).some((e) => e["event"] === "question" && e["session"] === "cli-res-1")).toBe(true);
    const resumed = await runCli(["resume", "cli-res-1", "--approve-ask", "--always-allow", ...common]);
    expect(resumed.exitCode).toBe(0);
    const events = readEvents(logFile);
    expect(events.some((e) => e["event"] === "settled" && e["session"] === "cli-res-1")).toBe(true);
  });

  test("sendCliOutcomeNotify skips sending when aborted", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const logFile = join(stateDir, "abort-notify.jsonl");
    setupNotify(stateDir, projectRoot, logFile);
    const hooks = openEngineHooksForProject({ stateDir, projectRoot });
    const ac = new AbortController();
    ac.abort();
    await runWithHooksCleanup(hooks, async () => {
      await sendCliOutcomeNotify(hooks, {
        runId: "aborted-1",
        projectRoot,
        status: "succeeded",
        signal: ac.signal,
      });
    });
    expect(existsSync(logFile)).toBe(false);
  });
});
