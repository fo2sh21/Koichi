import { COMPACTION_PROVISIONAL, GIST_CHECK } from "../../src/graph/engine/compact-run.ts";
import { OPENCODE_GO } from "../../src/providers/profiles.ts";

const raw = process.env["M6_EFFECTIVE_WINDOW"];
if (raw !== undefined) {
  const effectiveWindow = Number(raw);
  if (!Number.isInteger(effectiveWindow) || effectiveWindow <= 0) throw new Error(`M6_EFFECTIVE_WINDOW must be a positive integer, got ${raw}`);
  (OPENCODE_GO as { governor?: { effectiveWindow: number; softWindow: number } }).governor = { effectiveWindow, softWindow: effectiveWindow };
}

const target = process.env["M6_COMPACT_TARGET_FRACTION"];
if (target !== undefined) {
  const fraction = Number(target);
  if (!(fraction > 0 && fraction <= 1)) throw new Error(`M6_COMPACT_TARGET_FRACTION must be in (0, 1], got ${target}`);
  (COMPACTION_PROVISIONAL as { targetFraction: number }).targetFraction = fraction;
}

if (process.env["M6_GIST_CHECK"] === "1") GIST_CHECK.enabled = true;
