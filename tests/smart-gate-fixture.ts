import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { reviewerMayAnswer } from "../src/gateway/review/scope.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

export type Answer = "allow" | "deny" | "person" | "reviewer";
export type Answers = { build: Answer; smart: Answer; auto: Answer };
type Overrides = Partial<Parameters<typeof check>[2]>;

export function smartGate() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "smart-gate-")));
  const root = join(base, "proj");
  const outside = join(base, "other");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "a.txt"), "x");
  writeFileSync(join(outside, "f.txt"), "x");
  const registry = defaultRegistry();
  const raw = (tool: string, args: unknown, over: Overrides = {}) =>
    check(tool, args, {
      projectRoot: root,
      stateDir: join(base, "state"),
      registry,
      mode: "build",
      envelopeDefersToTable: true,
      permissions: mergePermissions(DEFAULT_TABLE, undefined, undefined),
      ...over,
    });
  const verdict = (tool: string, args: unknown, over: Overrides = {}): Answer => {
    const v = raw(tool, args, over);
    if (v.verdict !== "ask") return v.verdict;
    return reviewerMayAnswer(v) ? "reviewer" : "person";
  };
  const all = (tool: string, args: unknown): Answers => ({
    build: verdict(tool, args),
    smart: verdict(tool, args, { smart: true }),
    auto: verdict(tool, args, { autoTier: true }),
  });
  return { root, outside, raw, verdict, all, cmd: (command: string) => all("run_cmd", { command }), close: () => rmSync(base, { recursive: true, force: true }) };
}

export type SmartGate = ReturnType<typeof smartGate>;
