import { afterAll, describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { getAlwaysAllow } from "../src/gateway/gateway.ts";
import { runCli } from "../src/runtime/cli.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";

// --always-allow must record a run grant for the run; it used to be accepted and silently ignored.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-cli-aa-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  for (const d of [root, ext, stateDir]) mkdirSync(d);
  const manifestPath = join(base, "m.json");
  writeFileSync(
    manifestPath,
    JSON.stringify(buildDirectGraph({ id: "aa", tool: "write_file", args: { path: join(ext, "out.txt"), content: "ok" } })),
  );
  return { base, root, ext, stateDir, manifestPath, dbPath: join(base, "runs.db") };
}

const common = (s: ReturnType<typeof setup>) => [
  "--db", s.dbPath, "--state-dir", s.stateDir, "--project-root", s.root, "--allowed-roots", s.ext,
];

describe("CLI --always-allow", () => {
  test("run --always-allow records a run grant and the outside-root write proceeds", async () => {
    const s = setup();
    const out = await runCli(["run", s.manifestPath, "--run-id", "aa-run", "--always-allow", ...common(s)]);
    const db = openLog(s.dbPath);
    try {
      const ev = readRun(db, "aa-run").filter((e) => e.kind === "grant.recorded");
      expect(ev.map((e) => [e.actor, JSON.parse(e.payload).scope, JSON.parse(e.payload).grantKey])).toEqual([["user", "run", "always_allow"]]);
      expect(readRun(db, "aa-run").some((e) => e.kind === "policy.always_allow_changed")).toBe(false);
    } finally {
      db.close();
    }
    expect((out.output as { status: string }).status).toBe("succeeded");
    expect(readFileSync(join(s.ext, "out.txt"), "utf8")).toBe("ok");
  });

  test("without the flag the same outside-root write still pauses for approval", async () => {
    const s = setup();
    const out = await runCli(["run", s.manifestPath, "--run-id", "aa-none", ...common(s)]);
    expect((out.output as { status: string }).status).toBe("paused");
    const db = openLog(s.dbPath);
    try {
      expect(readRun(db, "aa-none").some((e) => e.kind === "policy.always_allow_changed")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("resume --always-allow records the grant once and the paused write proceeds", async () => {
    const s = setup();
    const paused = await runCli(["run", s.manifestPath, "--run-id", "aa-res", ...common(s)]);
    expect((paused.output as { status: string }).status).toBe("paused");
    const res = await runCli(["resume", "aa-res", "--always-allow", "--approve-plan", ...common(s)]);
    const db = openLog(s.dbPath);
    try {
      const ev = readRun(db, "aa-res").filter((e) => e.kind === "grant.recorded");
      expect(ev.length).toBe(1);
      expect(getAlwaysAllow(db, "aa-res")).toBe(false);
    } finally {
      db.close();
    }
    expect((res.output as { status: string }).status).not.toBe("failed");
  });
});
