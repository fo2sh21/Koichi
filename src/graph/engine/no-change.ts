import { appendEvent } from "../../core/event-log.ts";
import type { EffectClass } from "../../tools/contracts.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

export const NO_CHANGE_EVENT = "verifier.no_change";

// Only plain process_spawn qualifies: network, external, persistent and self_config effects reach past the project tree this diff covers.
export function recordNoChange(rc: RunContext, nodeId: string, effectEventId: number, effectClass: EffectClass | undefined): void {
  if (effectClass !== "process_spawn") return;
  withLogWriteRetry(NO_CHANGE_EVENT, () =>
    appendEvent(rc.db, rc.runId, NO_CHANGE_EVENT, { nodeId, effectEventId, effectClass }, { parentId: effectEventId, actor: "kernel" }),
  );
}
