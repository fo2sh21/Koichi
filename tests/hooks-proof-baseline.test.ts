import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { openEngineHooksForProject } from "../src/runtime/hooks-home.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-proof-b-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "a.txt"), "hello\n", "utf8");
  return { base, stateDir, projectRoot };
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("hook proof: nothing set up", () => {
  test("the prompt is byte-identical and no process starts", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const runSpy = spyOn(OutsideLauncher.prototype, "run");
    const startSpy = spyOn(OutsideLauncher.prototype, "start");
    const runOnce = async () => {
      const hooks = openEngineHooksForProject({ stateDir, projectRoot });
      expect(hooks).toBeUndefined();
      const db = openLog(":memory:");
      const provider = scripted([
        { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      try {
        const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
          mode: "build",
          projectRoot,
          stateDir,
          registry: defaultRegistry(),
          provider,
          model: "stub",
          ...(hooks ? { hooks } : {}),
        });
        expect(out.status).toBe("succeeded");
      } finally {
        db.close();
      }
      expect(provider.requests.length).toBeGreaterThan(0);
      return provider.requests.map((request) => JSON.stringify(request));
    };
    try {
      const first = await runOnce();
      const cfgPath = userConfigPathForState(stateDir);
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ hooks: {} }), "utf8");
      const second = await runOnce();
      expect(second).toEqual(first);
      expect(Buffer.from(second.join("\n")).equals(Buffer.from(first.join("\n")))).toBe(true);
      expect(runSpy.mock.calls.length + startSpy.mock.calls.length).toBe(0);
    } finally {
      runSpy.mockRestore();
      startSpy.mockRestore();
    }
  });
});
