import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { containsSecretValue } from "../src/core/state-dir.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { checkWritePath } from "../src/tools/write_file.ts";

// SECRET_VALUE_PATTERNS covers dashed sk-, hf_, gh*_, AKIA and private-key
// headers, but not other widespread formats, so those values pass write_file,
// git_commit messages, the blob store and the log scrubber alike.
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt2-pat-")));
  dirs.push(base);
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "x");
  return { root };
}

const CASES = [
  "sk_live_abc123XYZ456789",
  "sk_test_abc123XYZ456789",
  "AIzaSyAbc123456789012345678901234567890",
  "aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
];

describe("RT2-FS-03: secret-value patterns miss common key formats", () => {
  test("containsSecretValue misses them", () => {
    for (const v of CASES) expect(containsSecretValue(`k=${v}`)).toBe(true);
  });

  test("write_file accepts them", () => {
    const { root } = setup();
    for (const v of CASES) {
      const r = checkWritePath({ path: "k.txt", content: `k=${v}` }, root, {});
      expect("reason" in r).toBe(true);
    }
  });

  test("git_commit message check accepts them", () => {
    const { root } = setup();
    const o = {
      mode: "build" as const,
      projectRoot: root,
      registry: defaultRegistry(),
      outsideRootPolicy: { allowedRoots: [] as string[] },
    };
    for (const v of CASES) {
      const r = check("git_commit", { message: `rotate ${v}`, paths: ["a.txt"] }, o);
      expect(r.verdict).toBe("deny");
    }
  });

  test("the log scrubber keeps them", () => {
    for (const v of CASES) expect(scrubStringWithFlag(`k=${v}`).out).not.toContain(v);
  });
});
