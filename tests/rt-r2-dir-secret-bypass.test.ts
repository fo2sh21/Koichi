import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

// The secret hard deny screens only the top-level path operand, so a directory
// containing a secret file can be moved (including outside the root) or
// destroyed while the file itself is refused.
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt2-dir-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  const sub = join(root, "data");
  mkdirSync(sub);
  writeFileSync(join(sub, ".env"), "SECRET=1");
  writeFileSync(join(root, ".env"), "SECRET=1");
  return { root, ext, sub };
}

function allowAll(root: string, ext: string) {
  return {
    mode: "build" as const,
    projectRoot: root,
    registry: defaultRegistry(),
    outsideRootPolicy: { allowedRoots: [ext] },
    alwaysAllow: true,
  };
}

describe("RT2-FS-02: directory move/delete bypasses the secret hard deny", () => {
  test("the secret file itself is refused in allow-all mode (control)", () => {
    const { root, ext } = setup();
    expect(check("delete_path", { path: join(root, ".env") }, allowAll(root, ext)).verdict).toBe("deny");
  });

  test("moving a directory containing a secret is refused in allow-all mode", () => {
    const { root, ext, sub } = setup();
    const v = check("move_path", { from: sub, to: join(root, "data2") }, allowAll(root, ext));
    expect(v.verdict).toBe("deny");
  });

  test("moving a directory containing a secret outside the root is refused in allow-all mode", () => {
    const { root, ext, sub } = setup();
    const v = check("move_path", { from: sub, to: join(ext, "data") }, allowAll(root, ext));
    expect(v.verdict).toBe("deny");
  });

  test("recursively deleting a directory containing a secret is refused in allow-all mode", () => {
    const { root, ext, sub } = setup();
    const v = check("delete_path", { path: sub, recursive: true }, allowAll(root, ext));
    expect(v.verdict).toBe("deny");
  });
});
