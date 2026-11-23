import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

// Each command below runs project code, but none is marked runsProjectCode:
//   python -m <mod> runs a library module as a script (the normal spelling;
//     only the rare `python -m app.py` form matches hasScriptFile, while the
//     sibling `python app.py` is RUNS_CODE);
//   pip install <pkg> executes arbitrary setup code from the fetched package
//     (the sibling `npm install` is RUNS_CODE);
//   uv run <script> fetches and runs code (the siblings npx/bunx/pnpx/uvx/pipx
//     are opaque and `bun app.ts` is RUNS_CODE);
//   node --test runs the project's test files (the siblings `bun test`,
//     `npm test`, `pytest`, `vitest` are RUNS_CODE);
//   dotnet run / gradle build / mvn test build and run project code (the
//     siblings `cargo test/run/build`, `go test/run/build`, `make` are
//     RUNS_CODE).
// §23 requires runsProjectCode:true when in doubt, and grant-match only
// honours tainted grants for runsProjectCode commands, so marking these false
// lets a non-tainted grant cover code execution.
const CASES = [
  "python -m app",
  "pip install evil",
  "uv run app.py",
  "node --test",
  "dotnet run",
  "gradle build",
  "mvn test",
];

const STUBS = ["python", "pip", "uv", "node", "dotnet", "gradle", "mvn"];

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt3-cmd3-4-")));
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
    done() {
      process.env.PATH = saved;
      db.close();
    },
  };
}

describe("rt3-cmd cmd3-4: project-code runners escape runsProjectCode", () => {
  for (const cmd of CASES) {
    test(`${cmd} runs project code`, () => {
      const h = setup();
      try {
        expect(classifyCommand(cmd, { projectRoot: h.root }).runsProjectCode).toBe(true);
      } finally {
        h.done();
      }
    });
  }
});
