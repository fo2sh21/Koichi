import type { SqlDb } from "../core/sqlite.ts";
import { appendEvent, type Actor, type LogEvent } from "../core/event-log.ts";
import {
  getPinnedConstraints,
  getTouchedTargetHashes,
  mergeActiveConstraints,
  type ConstraintSpec,
} from "./constraints-check.ts";

export type { ConstraintSpec };
export { getPinnedConstraints, getTouchedTargetHashes, mergeActiveConstraints };
export * from "./chain.ts";

export function setAlwaysAllow(
  db: SqlDb,
  runId: string,
  enabled: boolean,
  actor: Actor,
  scope = "outside_root",
): LogEvent {
  if (actor !== "user") {
    throw new Error(`setAlwaysAllow requires actor 'user', got '${actor}'`);
  }
  return appendEvent(
    db,
    runId,
    "policy.always_allow_changed",
    { enabled: Boolean(enabled), scope },
    { actor: "user" },
  );
}
