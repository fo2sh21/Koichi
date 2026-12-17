import { defaultRegistry } from "../src/tools/registry.ts";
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
      registry: defaultRegistry(),
    });
    expect(item).toMatchObject({ type: "ask.opened", kind: "amendment", title: "Run git log --oneline -3 (not on the allowlist)" });
    expect((item as { argHash?: string }).argHash).toBeDefined();
  });

  test("cards offer allow-for-the-turn only where it differs from allow once", () => {
    const at = (command: string, askScope: string | undefined, reason: string) =>
      projectEvent(row(2, "run.paused", { tool: "run_cmd", ...(askScope ? { askScope } : {}), reason }, 1), { proposalArgs: () => ({ tool: "run_cmd", args: { command } }), registry: defaultRegistry() });
    expect(at("powershell -c Get-Date", undefined, "awaiting-ask")).toMatchObject({ grantable: false });
    expect(at("git status", "always_ask_class", "awaiting-ask")).toMatchObject({ grantable: false });
    expect(at("git status", "amendment", "awaiting-amendment")).toMatchObject({ grantable: false });
    expect(at("git status", undefined, "awaiting-ask")).not.toHaveProperty("grantable");
  });

  test("outside-root ask names the path", () => {
    const item = projectEvent(row(2, "run.paused", { tool: "list_dir", askScope: "outside_root", reason: "awaiting-ask" }, 1), {
      proposalArgs: () => ({ tool: "list_dir", args: { path: "D:/other" } }),
      registry: defaultRegistry(),
    });
    expect(item).toMatchObject({ type: "ask.opened", kind: "tool", title: "List D:/other (outside the project)" });
  });

  test("an explicit question still wins", () => {
    const item = projectEvent(row(2, "run.paused", { tool: "write_file", reason: "awaiting-ask", question: "proceed?" }, 1), {
      proposalArgs: () => ({ tool: "write_file", args: { path: "a.ts" } }),
      registry: defaultRegistry(),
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
