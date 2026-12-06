import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function buildAndRun(entry: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lma-compiled-workers-")));
  dirs.push(dir);
  const exe = join(dir, process.platform === "win32" ? "probe.exe" : "probe");
  const built = spawnSync(
    process.execPath,
    ["build", "--compile", "--define", 'KOICHI_COMPILED:"1"', "--outfile", exe, entry, "src/index/parse-worker.ts", "src/codemode/worker.ts"],
    { cwd: ROOT, encoding: "utf8" },
  );
  expect(built.status).toBe(0);
  const ran = spawnSync(exe, [], { cwd: dir, encoding: "utf8", timeout: 30_000 });
  return `${ran.stdout}${ran.stderr}`;
}

describe("workers in the compiled binary", () => {
  const out = (): string => (cached ??= buildAndRun("tests/fixtures/compiled-workers-entry.ts"));
  let cached: string | undefined;

  test("run_script finds its sandbox worker when the entry is in another folder, as in the real build", () => {
    expect(out()).toContain("SCRIPT:script-ok");
  }, 90_000);

  test("index parse workers load and parse in the compiled binary", () => {
    expect(out()).toContain("PARSE:compiledProbe");
  }, 90_000);

  test("the batched lstat worker runs in the compiled binary", () => {
    expect(out()).toContain("STAT:stat-ok");
  }, 90_000);
});
