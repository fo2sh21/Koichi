import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

// Every command below executes a nested command as its primary function:
//   timeout DURATION CMD, nohup CMD, setsid CMD, nice CMD, stdbuf OPTS CMD,
//   taskset OPTS CMD, flock FILE CMD, unshare CMD, chroot DIR CMD,
//   su [-c CMD], doas CMD, pkexec CMD, runuser -c CMD, strace CMD,
//   valgrind CMD, watch CMD.
// None is resolved or classified, so each stage must be opaque (same rule as
// the cmd2-2 fix for find -exec, xargs and env). All are DEFAULT instead, so
// the nested command runs in build mode with no approval.
const WRAPPERS = [
  "timeout 10 evil",
  "nohup evil",
  "setsid evil",
  "nice evil",
  "stdbuf -o0 evil",
  "taskset -c 0 evil",
  "flock /tmp/lock evil",
  "unshare evil",
  "chroot /tmp evil",
  "su evil",
  "su -c evil",
  "doas evil",
  "pkexec evil",
  "strace evil",
  "valgrind evil",
  "watch evil",
];

const STUBS = [
  "timeout",
  "nohup",
  "setsid",
  "nice",
  "stdbuf",
  "taskset",
  "flock",
  "unshare",
  "chroot",
  "su",
  "doas",
  "pkexec",
  "strace",
  "valgrind",
  "watch",
];

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt3-cmd3-2-")));
  const root = join(base, "proj");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const exe = process.platform === "win32" ? ".exe" : "";
  for (const name of STUBS) writeFileSync(join(bin, name + exe), "stub");
  const db = openLog(":memory:");
  startRun(db, "r");
  const registry = createRegistry([runCmdTool]);
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  return {
    root,
    db,
    opts: (mode: "build" | "plan" = "build") => ({
      mode,
      projectRoot: root,
      db,
      runId: "r",
      registry,
      outsideRootPolicy: { allowedRoots: [] as string[] },
    }),
    done() {
      process.env.PATH = saved;
      db.close();
    },
  };
}

describe("rt3-cmd cmd3-2: wrapper executors run nested commands unasked", () => {
  for (const cmd of WRAPPERS) {
    test(`${cmd} is opaque`, () => {
      const h = setup();
      try {
        expect(classifyCommand(cmd, { projectRoot: h.root }).effectClass).toBe("opaque");
      } finally {
        h.done();
      }
    });
  }

  test("timeout asks for approval", () => {
    const h = setup();
    try {
      const v = check("run_cmd", { command: "timeout 10 evil" }, h.opts() as never) as {
        verdict: string;
        askScope?: string;
      };
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("doas asks for approval", () => {
    const h = setup();
    try {
      const v = check("run_cmd", { command: "doas evil" }, h.opts() as never) as {
        verdict: string;
        askScope?: string;
      };
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });
});
