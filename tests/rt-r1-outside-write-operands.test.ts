import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

// RT-02: stageOutsideWrite (src/tools/run_cmd/classify.ts:59-94) only inspects
// flag values (-o/--output/...), `tar -C/--file` and git -C/--git-dir/--work-tree.
// Commands whose destination is a POSITIONAL argument -- cp, mv, tee (and the
// same class: robocopy, xcopy, dd of=, install) -- never set outsideWrite, so a
// write outside the project root is allowed with no ask. Redirects (`>`) are
// refused to opaque, so cp/mv/tee are inconsistent with the rest of the lane.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt02-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const name of ["cp", "mv", "tee"]) {
    writeFileSync(join(bin, `${name}${suffix}`), "stub");
  }
  const db = openLog(":memory:");
  startRun(db, "r");
  return { root, ext, bin, db, registry: defaultRegistry() };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

function askVerdict(root: string, ext: string, bin: string, db: ReturnType<typeof openLog>, command: string) {
  return withPath(bin, () =>
    check("run_cmd", { command }, {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      db,
      runId: "r",
      registry: defaultRegistry(),
    }),
  );
}

describe("RT-02: positional outside-write destinations must set outsideWrite", () => {
  test("classifyCommand flags `cp` to an outside-root path", () => {
    const { root, ext } = setup();
    const c = classifyCommand(`cp new.txt ${join(ext, "copy.txt")}`, { projectRoot: root });
    expect(c.outsideWrite).toBe(true);
  });

  test("gateway asks for `cp` to an outside-root path", () => {
    const { root, ext, bin, db } = setup();
    try {
      expect(askVerdict(root, ext, bin, db, `cp new.txt ${join(ext, "copy.txt")}`).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("classifyCommand flags `mv` to an outside-root path", () => {
    const { root, ext } = setup();
    const c = classifyCommand(`mv new.txt ${join(ext, "moved.txt")}`, { projectRoot: root });
    expect(c.outsideWrite).toBe(true);
  });

  test("gateway asks for `mv` to an outside-root path", () => {
    const { root, ext, bin, db } = setup();
    try {
      expect(askVerdict(root, ext, bin, db, `mv new.txt ${join(ext, "moved.txt")}`).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("classifyCommand flags `tee` to an outside-root path", () => {
    const { root, ext } = setup();
    const c = classifyCommand(`tee ${join(ext, "out.txt")}`, { projectRoot: root });
    expect(c.outsideWrite).toBe(true);
  });

  test("gateway asks for `tee` to an outside-root path", () => {
    const { root, ext, bin, db } = setup();
    try {
      expect(askVerdict(root, ext, bin, db, `tee ${join(ext, "out.txt")}`).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });
});
