import { expect, test } from "bun:test";
import { projectEvent } from "../src/daemon/project.ts";

function row(payload: unknown, kind = "skill.opened") {
  return {
    id: 1,
    run_id: "r1",
    parent_id: null,
    seq: 0,
    ts: "2026-01-01T00:00:00.000Z",
    actor: "kernel" as const,
    kind,
    payload_v: 1,
    payload: JSON.stringify(payload),
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
  };
}

test("skill.opened events project to the protocol item with valid who values only", () => {
  expect(projectEvent(row({ name: "alpha", who: "model" }))).toEqual({ type: "skill.opened", name: "alpha", who: "model" });
  expect(projectEvent(row({ name: "alpha", who: "user" }))).toEqual({ type: "skill.opened", name: "alpha", who: "user" });
  expect(projectEvent(row({ name: "alpha", who: "compaction" }))).toEqual({ type: "skill.opened", name: "alpha", who: "compaction" });
  expect(projectEvent(row({ name: "alpha", who: "other" }))).toBeNull();
  expect(projectEvent(row({ name: "", who: "model" }))).toBeNull();
  expect(projectEvent(row({ who: "model" }))).toBeNull();
});
