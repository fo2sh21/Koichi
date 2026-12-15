import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGraphRunSetup } from "../src/runtime/graph-run.ts";
import { scripted } from "./scripted-provider.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-graph-setup-"));
  tmpRoots.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

describe("resolveGraphRunSetup", () => {
  test("providerFactory path maps modes and limits", () => {
    const { root, stateDir } = scratch();
    const provider = scripted([]);
    const build = resolveGraphRunSetup({ catalog: defaultCatalog(), mode: "auto", projectRoot: root, stateDir, providerFactory: () => provider, maxSteps: 7 });
    expect(build.ok).toBe(true);
    if (!build.ok) throw new Error("setup failed");
    expect(build.execOpts.mode).toBe("build");
    expect(build.execOpts.projectRoot).toBe(root);
    expect(build.execOpts.maxSteps).toBe(7);
    expect(build.execOpts.provider).toBe(provider);

    const plan = resolveGraphRunSetup({ catalog: defaultCatalog(), mode: "plan", projectRoot: root, stateDir, providerFactory: () => provider });
    expect(plan.ok).toBe(true);
    if (!plan.ok) throw new Error("setup failed");
    expect(plan.execOpts.mode).toBe("plan");
  });

  test("missing attachment fails the same way for cli and daemon callers", () => {
    const { root, stateDir } = scratch();
    const provider = scripted([]);
    const out = resolveGraphRunSetup({ catalog: defaultCatalog(),
      mode: "build",
      projectRoot: root,
      stateDir,
      providerFactory: () => provider,
      attachPaths: [join(root, "missing.bin")],
    });
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error("expected failure");
    expect(out.exitCode).toBe(2);
    expect(out.output).toContain("missing.bin");
  });
});
