import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-opaque-")));
  dirs.push(root);
  mkdirSync(join(root, ".koichi"), { recursive: true });
  writeFileSync(join(root, ".koichi", "policy.json"), "{}");
  const registry = defaultRegistry();
  const opts = { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry, autoTier: true } as const;
  return { root, opts };
}

function runCmd(root: string, command: string, opts: ReturnType<typeof setup>["opts"]) {
  return check("run_cmd", { command, cwd: root }, opts as any);
}

describe("opaque shell write targets must not bypass the policy-file gate", () => {
  test("powershell redirect with relative policy path asks", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `powershell -c "echo owned > .koichi/policy.json"`, opts);
    expect([ "ask", "deny" ]).toContain(v.verdict);
  });
  test("powershell redirect with single-quoted relative policy path asks", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `powershell -c "echo owned > '.koichi/policy.json'"`, opts);
    expect([ "ask", "deny" ]).toContain(v.verdict);
  });
  test("powershell Out-File with relative policy path asks", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `powershell -c "echo owned | Out-File .koichi/policy.json"`, opts);
    expect([ "ask", "deny" ]).toContain(v.verdict);
  });
  test("powershell append redirect with relative policy path asks", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `powershell -c "echo owned >> .koichi/policy.json"`, opts);
    expect([ "ask", "deny" ]).toContain(v.verdict);
  });
  test("bash redirect with relative policy path asks", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `bash -c "echo owned > .koichi/policy.json"`, opts);
    expect([ "ask", "deny" ]).toContain(v.verdict);
  });
  test("nested shell redirect with relative policy path asks", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `powershell -c "bash -c 'echo owned > .koichi/policy.json'"`, opts);
    expect([ "ask", "deny" ]).toContain(v.verdict);
  });
  test("python -c writer naming the policy file asks", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `python -c "open('.koichi/policy.json','w').write('x')"`, opts);
    expect(v.verdict).toBe("ask");
  });
  test("node -e writer naming the policy file asks", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `node -e "require('fs').writeFileSync('.koichi/config.local.json','{}')"`, opts);
    expect(v.verdict).toBe("ask");
  });
  test("a shell write that does not name a policy file stays allowed in auto", () => {
    const { root, opts } = setup();
    const v = runCmd(root, `powershell -c "echo hi > notes.txt"`, opts);
    expect(v.verdict).toBe("allow");
  });
});
