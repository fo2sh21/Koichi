import { appendEvent } from "../../core/event-log.ts";
import type { EffectClass } from "../../tools/contracts.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

export const NO_CHANGE_EVENT = "verifier.no_change";

export interface NoChangeScope {
  outsideWrite?: boolean | undefined;
  inProjectRoot?: boolean | undefined;
  command?: unknown;
}

// The tree snapshot skips .git, node_modules, dist and gitignored paths, so git commands can change state it never sees.
function runsGit(command: unknown): boolean {
  return typeof command === "string" && /(^|[;&|(]\s*|\s)git(\.exe)?(\s|$)/i.test(command);
}

// Only plain process_spawn inside the project qualifies: network, external, persistent and self_config effects reach past the project tree this diff covers.
export function recordNoChange(rc: RunContext, nodeId: string, effectEventId: number, effectClass: EffectClass | undefined, scope: NoChangeScope): void {
  if (effectClass !== "process_spawn") return;
  if (scope.outsideWrite === true || scope.inProjectRoot === false || runsGit(scope.command)) return;
  withLogWriteRetry(NO_CHANGE_EVENT, () =>
    appendEvent(rc.db, rc.runId, NO_CHANGE_EVENT, { nodeId, effectEventId, effectClass }, { parentId: effectEventId, actor: "kernel" }),
  );
}
