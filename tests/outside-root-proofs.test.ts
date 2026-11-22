import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { childEnv } from "../src/tools/run_cmd/env.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-outside-proofs-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const name of ["git", "gh", "curl", "tar"]) {
    writeFileSync(join(bin, `${name}${suffix}`), "stub");
  }
  const db = openLog(":memory:");
  startRun(db, "r");
  const registry = defaultRegistry();
  return { root, ext, bin, db, registry };
}

const buildOpts = (root: string, ext: string, db: ReturnType<typeof openLog>, registry: ReturnType<typeof defaultRegistry>) => ({
  mode: "build" as const,
  projectRoot: root,
  outsideRootPolicy: { allowedRoots: [ext] },
  db,
  runId: "r",
  registry,
});

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

describe("M2.10: outside-root and always-ask proofs", () => {
  test("write_file outside the root asks in default mode", () => {
    const { root, ext, db, registry } = setup();
    try {
      const v = check("write_file", { path: join(ext, "note.txt"), content: "hi" }, buildOpts(root, ext, db, registry));
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("outside_root");
      expect(v.abs).toBe(join(ext, "note.txt"));
    } finally {
      db.close();
    }
  });

  test("write_file outside the root is allowed under allow-all", () => {
    const { root, ext, registry } = setup();
    const v = check(
      "write_file",
      { path: join(ext, "note.txt"), content: "hi" },
      { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, registry, alwaysAllow: true },
    );
    expect(v.verdict).toBe("allow");
  });

  test("write_file outside the root is denied in plan mode", () => {
    const { root, ext, db, registry } = setup();
    try {
      const v = check(
        "write_file",
        { path: join(ext, "note.txt"), content: "hi" },
        { ...buildOpts(root, ext, db, registry), mode: "plan" as const },
      );
      expect(v.verdict).toBe("deny");
    } finally {
      db.close();
    }
  });

  test("run_cmd with an outside write asks in default mode", () => {
    const { root, ext, bin, db, registry } = setup();
    try {
      const v = withPath(bin, () =>
        check("run_cmd", { command: `tar -cf ${join(ext, "out.tar")} .` }, buildOpts(root, ext, db, registry)),
      );
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("outside_root");
    } finally {
      db.close();
    }
  });

  test("git push is denied in run_cmd with a user-approval hint", () => {
    const { root, ext, bin, db, registry } = setup();
    try {
      const v = withPath(bin, () => check("run_cmd", { command: "git push" }, buildOpts(root, ext, db, registry)));
      expect(v.verdict).toBe("deny");
      if (v.verdict === "deny") expect(v.reason).toContain("ask the user");
    } finally {
      db.close();
    }
  });

  test("gh pr create asks even inside the project", () => {
    const { root, ext, bin, db, registry } = setup();
    try {
      const v = withPath(bin, () =>
        check("run_cmd", { command: "gh pr create --title t --body b" }, buildOpts(root, ext, db, registry)),
      );
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("always_ask_class");
    } finally {
      db.close();
    }
  });

  test("mutating curl asks even inside the project", () => {
    const { root, ext, bin, db, registry } = setup();
    try {
      const v = withPath(bin, () =>
        check(
          "run_cmd",
          { command: "curl -X POST https://example.com -d hi" },
          buildOpts(root, ext, db, registry),
        ),
      );
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("always_ask_class");
    } finally {
      db.close();
    }
  });

  test("child processes never inherit repo or provider credentials", () => {
    const { root } = setup();
    const env = childEnv(root, {
      ...process.env,
      GIT_DIR: "x",
      GIT_WORK_TREE: "y",
      GH_TOKEN: "z",
      GITHUB_TOKEN: "w",
      OPENCODE_GO_API_KEY: "v",
    });
    for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GH_TOKEN", "GITHUB_TOKEN", "OPENCODE_GO_API_KEY"]) {
      expect(k in env).toBe(false);
    }
  });
});
