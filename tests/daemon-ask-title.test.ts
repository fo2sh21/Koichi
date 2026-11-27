import { describe, test, expect } from "bun:test";
import { projectEvent } from "../src/daemon/project.ts";
import { askTitle } from "../src/daemon/ask-title.ts";
import type { LogEvent } from "../src/core/event-log.ts";

const row = (id: number, kind: string, payload: unknown, parentId: number | null = null): LogEvent =>
  ({ id, run_id: "r1", seq: id, ts: "2026-11-27T00:00:00.000Z", actor: "kernel", kind, payload: JSON.stringify(payload), parent_id: parentId }) as unknown as LogEvent;

describe("ask titles", () => {
  test("amendment ask names the command", () => {
    const args = { command: "git log --oneline -3" };
    const item = projectEvent(row(2, "run.paused", { tool: "run_cmd", askScope: "amendment", reason: "awaiting-amendment" }, 1), {
      proposalArgs: () => ({ tool: "run_cmd", args }),
    });
    expect(item).toMatchObject({ type: "ask.opened", kind: "amendment", title: "Run git log --oneline -3 (not on the allowlist)" });
    expect((item as { argHash?: string }).argHash).toBeDefined();
  });

  test("opaque and always-ask commands can't be allowed for the session", () => {
    const opts = { proposalArgs: () => ({ tool: "run_cmd", args: { command: "node -e 1" } }) };
    const opaque = projectEvent(row(2, "run.paused", { tool: "run_cmd", askScope: "amendment", reason: "awaiting-amendment" }, 1), opts);
    expect(opaque).toMatchObject({ sessionGrant: false });
    const always = projectEvent(row(2, "run.paused", { tool: "run_cmd", askScope: "always_ask_class", reason: "awaiting-ask" }, 1), opts);
    expect(always).toMatchObject({ sessionGrant: false });
    const spawn = projectEvent(row(2, "run.paused", { tool: "run_cmd", askScope: "amendment", reason: "awaiting-amendment" }, 1), { proposalArgs: () => ({ tool: "run_cmd", args: { command: "git status" } }) });
    expect(spawn).not.toHaveProperty("sessionGrant");
  });

  test("project-code commands warn what a session grant covers", () => {
    const item = projectEvent(row(2, "run.paused", { tool: "run_cmd", askScope: "amendment", reason: "awaiting-amendment" }, 1), {
      proposalArgs: () => ({ tool: "run_cmd", args: { command: "node app.js" } }),
    });
    expect((item as { title: string }).title).toContain("runs project code");
  });

  test("outside-root ask names the path", () => {
    const item = projectEvent(row(2, "run.paused", { tool: "list_dir", askScope: "outside_root", reason: "awaiting-ask" }, 1), {
      proposalArgs: () => ({ tool: "list_dir", args: { path: "D:/other" } }),
    });
    expect(item).toMatchObject({ type: "ask.opened", kind: "tool", title: "List D:/other (outside the project)" });
  });

  test("an explicit question still wins", () => {
    const item = projectEvent(row(2, "run.paused", { tool: "write_file", reason: "awaiting-ask", question: "proceed?" }, 1), {
      proposalArgs: () => ({ tool: "write_file", args: { path: "a.ts" } }),
    });
    expect(item).toMatchObject({ title: "proceed?" });
  });

  test("askTitle falls back to the tool name", () => {
    expect(askTitle("custom_tool", "custom_tool", undefined)).toBe("custom_tool");
    expect(askTitle("write_file", "src/a.ts", "irreversible")).toBe("Write src/a.ts (can't be undone)");
  });

  test("an envelope amendment for a read names the outside path", () => {
    expect(askTitle("list_dir", "C:/", "amendment")).toBe("List C:/ (outside the project)");
    expect(askTitle("write_file", "a.ts", "amendment")).toBe("Write a.ts (beyond this task's limits)");
  });
});
