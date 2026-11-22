import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

const STUBS = [
  "git", "find", "xargs", "env", "perl", "ruby", "php", "pypy", "python",
  "cscript", "wscript", "mshta", "rundll32", "pnpm", "yarn", "npm", "npx",
  "rm", "unlink", "shred", "sort", "tar", "unzip", "7z", "ln", "curl",
  "wget", "agent-browser", "agent-desktop",
];

export function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt2-cmd-")));
  const root = join(base, "proj");
  const outside = join(base, "outside");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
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
    outside,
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

export function verdictOf(h: ReturnType<typeof setup>, command: string, mode: "build" | "plan" = "build") {
  return check("run_cmd", { command }, h.opts(mode) as never) as { verdict: string; askScope?: string; reason?: string };
}
