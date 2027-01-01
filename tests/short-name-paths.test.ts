import { afterAll, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInAllowedRoots, verifyRestorePathChain } from "../src/tools/paths.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { checkWritePath, writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function shortOf(p: string): string | null {
  if (process.platform !== "win32") return null;
  try {
    const out = execSync(`cmd /c for %I in ("${p}") do @echo %~sI`, { encoding: "utf8" })
      .trim()
      .split(/\r?\n/)
      .pop()!
      .trim();
    return /~\d/.test(out) ? out : null;
  } catch {
    return null;
  }
}

const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-shortnames-")));
dirs.push(base);
const longDir = join(base, "LongDirectoryNameForTest");
mkdirSync(longDir, { recursive: true });
writeFileSync(join(longDir, "hello.txt"), "short-ok");
writeFileSync(join(base, "credentials.json"), "{}");

const SHORT_BASE = shortOf(base);
const SHORT_DIR = shortOf(longDir);
const SHORT_FILE = shortOf(join(longDir, "hello.txt"));
const SHORT_CRED = shortOf(join(base, "credentials.json"));
const SHORTS = SHORT_BASE !== null && SHORT_DIR !== null && SHORT_FILE !== null && SHORT_CRED !== null;
const it = SHORTS ? test : test.skip;

describe("M2.10: 8.3 short names expand before policy checks", () => {
  it("expands an existing short directory and file to the long target", () => {
    const dir = resolveInAllowedRoots(base, [], SHORT_DIR!);
    expect(dir.status).toBe("ok");
    if (dir.status === "ok") {
      expect(dir.abs).toBe(longDir);
      expect(dir.inProjectRoot).toBe(true);
    }
    const file = resolveInAllowedRoots(base, [], SHORT_FILE!);
    expect(file.status).toBe("ok");
    if (file.status === "ok") expect(file.abs).toBe(join(longDir, "hello.txt"));
  });

  it("rejects a non-existent short name with the current reason", () => {
    const missing = resolveInAllowedRoots(base, [], join(SHORT_DIR!, "NOSUCH~1.TXT"));
    expect(missing.status).toBe("unreadable");
    if (missing.status === "unreadable") {
      expect(missing.detail).toBe("8.3 short-name segment rejected: NOSUCH~1.TXT");
    }
    const check = checkWritePath({ path: "NOSUCH~1.TXT", content: "hi" }, base);
    expect("reason" in check).toBe(true);
  });

  it("refuses a secret reached through its short name", () => {
    const write = checkWritePath({ path: SHORT_CRED!, content: "hi" }, base);
    expect("reason" in write).toBe(true);
    if ("reason" in write) expect(write.reason).toContain("secret");
    expect(typeof readFileTool.validate({ path: SHORT_CRED! }, base)).toBe("string");
  });

  it("serves a short-form project root for inside paths", () => {
    const file = resolveInAllowedRoots(SHORT_BASE!, [], "LongDirectoryNameForTest/hello.txt");
    expect(file.status).toBe("ok");
    if (file.status === "ok") expect(file.abs).toBe(join(longDir, "hello.txt"));
    const check = checkWritePath({ path: "LongDirectoryNameForTest/from-short-root.txt", content: "hi" }, SHORT_BASE!);
    expect("abs" in check).toBe(true);
    if ("abs" in check) expect(check.abs).toBe(join(longDir, "from-short-root.txt"));
  });

  it("lands writes through a short path on the expanded long target", () => {
    const out = writeFileTool.run(
      { path: join(SHORT_DIR!, "via-short.txt"), content: "via-short" },
      { projectRoot: base },
    ) as { abs: string };
    expect(out.abs).toBe(join(longDir, "via-short.txt"));
    expect(readFileSync(join(longDir, "via-short.txt"), "utf8")).toBe("via-short");
  });

  it("accepts an outside restore path with a short folder name and still refuses a junction", () => {
    const outsideRoot = join(base, "not-a-project");
    const existing = verifyRestorePathChain([outsideRoot], join(SHORT_DIR!, "hello.txt"));
    expect(existing).toMatchObject({ ok: true, canonicalTarget: join(longDir, "hello.txt"), existed: true });
    const missing = verifyRestorePathChain([outsideRoot], join(SHORT_DIR!, "new-file.txt"));
    expect(missing).toMatchObject({ ok: true, canonicalTarget: join(longDir, "new-file.txt"), existed: false });

    const junction = join(base, "short-junction");
    symlinkSync(longDir, junction, "junction");
    const linked = verifyRestorePathChain([outsideRoot], join(junction, "hello.txt"));
    expect(linked.ok).toBe(false);
    if (!linked.ok) expect(linked.reason).toContain("symlink segment rejected");
  });
});
