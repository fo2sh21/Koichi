import { OPENCODE_GO } from "../../src/providers/profiles.ts";

const raw = process.env["M6_EFFECTIVE_WINDOW"];
if (raw !== undefined) {
  const effectiveWindow = Number(raw);
  if (!Number.isInteger(effectiveWindow) || effectiveWindow <= 0) throw new Error(`M6_EFFECTIVE_WINDOW must be a positive integer, got ${raw}`);
  (OPENCODE_GO as { governor?: { effectiveWindow: number } }).governor = { effectiveWindow };
}
