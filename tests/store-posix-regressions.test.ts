import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { verifyCanonicalExistingChain } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratchRoot(): string {
  const base = mkdtempSync(join(tmpdir(), "lma-posix-reg-"));
  dirs.push(base);
  return realpathSync.native(base);
}

describe("posix regressions", () => {
  test("an absolute path under the root verifies when the cwd is elsewhere", () => {
    const root = scratchRoot();
    mkdirSync(join(root, "a", "b"), { recursive: true });
    expect(process.cwd()).not.toBe(root);
    const res = verifyCanonicalExistingChain(root, join(root, "a", "b"));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.canonicalTarget).toBe(join(root, "a", "b"));
  });

  test("write_file writes into a nested directory of an absolute root", async () => {
    const root = scratchRoot();
    const abs = join(root, "sub", "f.txt");
    await writeFileTool.run({ path: "sub/f.txt", content: "hi" }, { projectRoot: root, abs });
    expect(readFileSync(abs, "utf8")).toBe("hi");
  });

  test("an exited but unreaped child is not alive", async () => {
    const child = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore" });
    const deadline = Date.now() + 10000;
    let alive = true;
    while (alive && Date.now() < deadline) {
      Bun.sleepSync(20);
      alive = isPidAlive(child.pid);
    }
    expect(alive).toBe(false);
    await child.exited;
  });
});
