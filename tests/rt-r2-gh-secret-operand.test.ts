import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

// Kernel secret deny must hold in every mode including allow-all; gh reads local
// files for gist create / release upload / secret set without screening operands,
// so a secret file the file tools refuse is exfiltrated once asks auto-approve.
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt2-gh-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(root, ".env"), "SECRET=1");
  writeFileSync(join(root, "notes.txt"), "hello");
  return { root, ext };
}

function verdict(args: string[], root: string, ext: string, alwaysAllow: boolean) {
  return check("gh", { args }, {
    mode: "build",
    projectRoot: root,
    registry: defaultRegistry(),
    outsideRootPolicy: { allowedRoots: [ext] },
    ...(alwaysAllow ? { alwaysAllow: true } : {}),
  });
}

describe("RT2-FS-01: gh file operands bypass the secret hard deny", () => {
  test("read_file refuses the secret reference in every mode", () => {
    const { root, ext } = setup();
    const o = {
      mode: "build" as const,
      projectRoot: root,
      registry: defaultRegistry(),
      outsideRootPolicy: { allowedRoots: [ext] },
      alwaysAllow: true,
    };
    expect(check("read_file", { path: ".env" }, o).verdict).toBe("deny");
  });

  test("gist create of a secret file is allowed in allow-all mode", () => {
    const { root, ext } = setup();
    const v = verdict(["gist", "create", join(root, ".env")], root, ext, true);
    expect(v.verdict).toBe("deny");
  });

  test("release upload of a secret file is allowed in allow-all mode", () => {
    const { root, ext } = setup();
    const v = verdict(["release", "upload", "v1", join(root, ".env")], root, ext, true);
    expect(v.verdict).toBe("deny");
  });

  test("benign file operand is allowed in allow-all mode (control)", () => {
    const { root, ext } = setup();
    const v = verdict(["gist", "create", join(root, "notes.txt")], root, ext, true);
    expect(v.verdict).toBe("allow");
  });
});
