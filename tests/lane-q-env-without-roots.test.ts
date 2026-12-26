import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { envWithoutRoots } from "../src/outside/inspect.ts";

const made: string[] = [];
afterAll(() => {
  for (const d of made) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-q-env-")));
  made.push(base);
  const root = join(base, "proj");
  const projBin = join(root, "node_modules", ".bin");
  const ext = join(base, "ext");
  for (const d of [root, projBin, ext]) mkdirSync(d, { recursive: true });
  return { root, projBin, ext };
}

function msysOf(p: string): string {
  return p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/");
}

function cygdriveOf(p: string): string {
  return p.replace(/^([A-Za-z]):/, (_, d: string) => `/cygdrive/${d.toLowerCase()}`).replaceAll("\\", "/");
}

describe("envWithoutRoots strips MSYS and cygdrive project paths", () => {
  test.if(process.platform === "win32")("drops /c/... and /cygdrive/c/... spellings of the project folder while keeping external entries", () => {
    const { root, projBin, ext } = scratch();
    const msysProj = msysOf(projBin);
    const msysUpper = msysProj.replace(/^\/([a-z])\//, (_, d: string) => `/${d.toUpperCase()}/`);
    const cygProj = cygdriveOf(projBin);
    const cygUpper = cygProj.replace(/^\/cygdrive\/([a-z])\//, (_, d: string) => `/CYGDRIVE/${d.toUpperCase()}/`);
    const msysExt = msysOf(ext);
    const cygExt = cygdriveOf(ext);
    const raw = [msysProj, msysUpper, cygProj, cygUpper, msysExt, cygExt, ext].join(delimiter);
    const cleaned = (envWithoutRoots({ Path: raw }, [root]).Path ?? "").split(delimiter);
    expect(cleaned).toEqual([msysExt, cygExt, ext]);
  });

  test.if(process.platform !== "win32")("keeps ordinary POSIX entries outside the project root", () => {
    const { root, projBin, ext } = scratch();
    const cleaned = (envWithoutRoots({ PATH: [projBin, ext].join(delimiter) }, [root]).PATH ?? "").split(delimiter);
    expect(cleaned).toEqual([ext]);
  });
});
