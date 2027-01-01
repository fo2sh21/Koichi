import { describe, expect, test } from "bun:test";
import {
  HOOK_DEFAULT_TIMEOUT_MS,
  HOOK_JOBS,
  HOOK_MAX_TIMEOUT_MS,
  JANITOR_MOMENTS,
  NOTIFY_MOMENTS,
} from "../src/hooks/types.ts";

describe("hook types and limits", () => {
  test("list the four jobs, their moments and their time limits", () => {
    expect(HOOK_JOBS).toEqual(["notify", "bodyguard", "janitor", "auto-approve"]);
    expect(NOTIFY_MOMENTS).toEqual(["settled", "failed", "question"]);
    expect(JANITOR_MOMENTS).toEqual(["edit", "settled"]);
    expect(HOOK_DEFAULT_TIMEOUT_MS).toEqual({ notify: 10_000, bodyguard: 10_000, janitor: 30_000, "auto-approve": 30_000 });
    expect(HOOK_MAX_TIMEOUT_MS).toBe(120_000);
  });
});
