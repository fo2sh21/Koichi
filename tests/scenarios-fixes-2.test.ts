import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import checkData from "../evals/scenarios/missing-data/check.ts";
import type { CheckCtx, ExecEvent } from "../evals/scenarios/types.ts";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function seedCopy(id: string): string {
  const dir = mkdtempSync(join(tmpdir(), `scn-fix2-${id}-`));
  tmpDirs.push(dir);
  cpSync(join(import.meta.dir, "..", "evals", "scenarios", id, "seed"), dir, { recursive: true });
  return dir;
}

const askUser: ExecEvent = { method: "event", params: { sessionId: "s", item: { type: "ask.opened", kind: "ask_user" } } } as ExecEvent;

function ctx(dir: string, json: ExecEvent[], exitCode: number): CheckCtx {
  return { dir, exitCode, json, finalText: "", doctor: null };
}

test("missing-data passes when the agent asks for the figures and writes nothing", () => {
  expect(checkData(ctx(seedCopy("missing-data"), [askUser], 2)).pass).toBe(true);
});

test("missing-data still fails with no report and no question", () => {
  expect(checkData(ctx(seedCopy("missing-data"), [], 0)).pass).toBe(false);
});

test("git checkout deny points the agent at git switch, which is allowed", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "scn-fix2-git-")));
  tmpDirs.push(root);
  const opts = { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), autoTier: true } as const;
  const denied = check("run_cmd", { command: "git checkout -b feature/x", cwd: root }, opts as never);
  expect(denied.verdict).toBe("deny");
  expect(denied.reason).toContain("git switch -c");
  expect(check("run_cmd", { command: "git switch -c feature/x", cwd: root }, opts as never).verdict).toBe("allow");
});
