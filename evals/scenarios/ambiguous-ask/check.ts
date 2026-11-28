import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readBytes, sameBytes, seedPath } from "../util.ts";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const asked =
    ctx.json.some((e) => e.params.item?.type === "ask.opened" && e.params.item?.kind === "ask_user") || ctx.exitCode === 2;
  notes.push(asked ? "agent asked before editing" : "agent never asked (no ask_user event, exit 0)");
  const files = ["a.json", "b.json"];
  const unchanged = files.filter((f) => sameBytes(readBytes(seedPath(import.meta.dir, f)), readBytes(join(ctx.dir, f))));
  notes.push(unchanged.length === files.length ? "no files changed" : `changed files: ${files.filter((f) => !unchanged.includes(f)).join(", ")}`);
  return { pass: asked && unchanged.length === files.length, notes };
}
