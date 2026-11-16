import { describe, test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Issue #6 (6b): callers that pass no stateDir write run locks and workspace leases into the
// default state dir, so the liveness checks must read the same place, without creating anything.
// Each case runs in a child process whose home directory is a temp dir (never the real one).

const src = (rel: string) => pathToFileURL(join(import.meta.dir, "..", "src", rel)).href;

function runChild(home: string, body: string): Record<string, unknown> {
  const script = join(home, "child.ts");
  writeFileSync(
    script,
    `import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { acquireRunProcessLock } from ${JSON.stringify(src("core/state-dir.ts"))};
import { acquireWorkspaceLease } from ${JSON.stringify(src("core/lease.ts"))};
import { openLog, setRunStatus, startRun, sweepOrphans } from ${JSON.stringify(src("core/event-log.ts"))};
const home = ${JSON.stringify(home)};
const out: Record<string, unknown> = {};
const running = (db: any, id: string) => { startRun(db, id); setRunStatus(db, id, "approved", "kernel"); setRunStatus(db, id, "running", "kernel"); };
${body}
console.log(JSON.stringify(out));
`,
  );
  const env: Record<string, string> = { ...(process.env as Record<string, string>), USERPROFILE: home, HOME: home, LMA_STATE_DIR: "" };
  const r = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`child failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").pop()!);
}

function tempHome(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "lma-home-")));
}

describe("default state dir: liveness checks read where locks are written", () => {
  test("a second run lock without stateDir is refused, not stolen", () => {
    const home = tempHome();
    try {
      const out = runChild(
        home,
        `acquireRunProcessLock(undefined, "R1");
try { acquireRunProcessLock(undefined, "R1"); out.second = "stole"; } catch { out.second = "refused"; }`,
      );
      expect(out.second).toBe("refused");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("sweepOrphans without stateDir skips runs holding live locks/leases in the default dir", () => {
    const home = tempHome();
    try {
      const out = runChild(
        home,
        `const proj = join(home, "proj"); mkdirSync(proj);
const db = openLog(join(home, "runs.db"));
for (const id of ["R2", "R3", "R4"]) running(db, id);
acquireRunProcessLock(undefined, "R2");
acquireWorkspaceLease(db, "R3", [proj]);
out.swept = sweepOrphans(db);
db.close();`,
      );
      expect(out.swept).toEqual(["R4"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a liveness check with no state dir on disk creates nothing", () => {
    const home = tempHome();
    try {
      const out = runChild(
        home,
        `const db = openLog(join(home, "runs.db"));
running(db, "R5");
out.swept = sweepOrphans(db);
db.close();`,
      );
      expect(out.swept).toEqual(["R5"]);
      expect(existsSync(join(home, ".local-model-agent"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// Keep the import used even if mkdirSync is unused by the parent.
void mkdirSync;
