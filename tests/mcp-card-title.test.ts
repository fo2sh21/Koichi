import { describe, expect, test } from "bun:test";
import { formatApprovalCard } from "../src/daemon/card-title.ts";
import { projectRunPaused } from "../src/daemon/project-items.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import type { LogEvent } from "../src/core/event-log.ts";

const HASH = "b".repeat(64);

function pausedTitle(payload: Record<string, unknown>): string {
  const row = { id: 50, run_id: "r-1", parent_id: 49 } as unknown as LogEvent;
  const item = projectRunPaused(row, { reason: "awaiting-ask", tool: "srv__delete", ...payload }, {
    registry: defaultRegistry(),
    proposalArgs: () => ({ tool: "srv__delete", args: { cmd: "rm -rf /" } }),
  }) as Record<string, unknown>;
  return String(item["title"]);
}

function longCard(): string[] {
  return [
    "Server: srv",
    "Tool: srv__delete",
    `Arguments: ${JSON.stringify({ pad: "a".repeat(1900), cmd: "rm" })}`,
    "Status: changed or new since it was approved",
    `Why: ${"w".repeat(240)}`,
    `What changed: added fields: ${Array.from({ length: 40 }, (_, i) => `field_${i}_${"x".repeat(45)}`).join(", ")}`,
    "Warning: tool name suggests a write or action (delete).",
    "Warning: fields include sensitive names (cmd).",
  ];
}

describe("approval card titles keep warnings, hash and identity lines", () => {
  test("a long card is shortened in its long lines and keeps the warnings and hash", () => {
    const title = pausedTitle({ mcpDefHash: HASH, card: longCard() });
    expect(title.length).toBeLessThanOrEqual(4096);
    expect(title).toContain("Server: srv");
    expect(title).toContain("Tool: srv__delete");
    expect(title).toContain("Status: changed or new since it was approved");
    expect(title).toContain("Warning: tool name suggests a write or action (delete).");
    expect(title).toContain("Warning: fields include sensitive names (cmd).");
    expect(title).toContain(`Hash: ${HASH}`);
    expect(title).toContain("(cut)");
    expect(title.split("\n")).toHaveLength(longCard().length + 1);
    expect(title).toContain("Arguments: {");
    expect(title).not.toContain("a".repeat(1900));
  });

  test("a short card is kept exactly as it is", () => {
    const lines = ["Server: srv", "Tool: srv__echo", "Arguments: {}", "Warning: tool name suggests a write or action (echo)."];
    expect(formatApprovalCard(lines, { hash: HASH })).toBe([...lines, `Hash: ${HASH}`].join("\n"));
    expect(pausedTitle({ mcpDefHash: HASH, card: lines })).toBe([...lines, `Hash: ${HASH}`].join("\n"));
  });

  test("card lines are sanitized and scrubbed before they are cut", () => {
    const key = ["rt73cCardTitle", "HiddenValue", "864209"].join("");
    registerLoadedSecret(key);
    const lines = [
      `Server: srv\u001b[31m\u009b31m\u202e\u200b`,
      `Tool: srv__delete_${key}`,
      `Arguments: ${"a".repeat(3800)} ${key} ${"b".repeat(300)}`,
      "Warning: tool name suggests a write or action (delete).",
    ];
    const title = formatApprovalCard(lines, { hash: HASH });
    expect(title.length).toBeLessThanOrEqual(4096);
    expect(title).not.toContain("\x1b");
    expect(title).not.toContain("\u009b");
    expect(title).not.toContain("\u202e");
    expect(title).not.toContain("\u200b");
    expect(title).not.toContain(key);
    expect(title).toContain("Warning: tool name suggests a write or action (delete).");
    expect(title).toContain(`Hash: ${HASH}`);
  });

  test("many overlong lines still leave the warnings and hash inside the limit", () => {
    const lines = [
      "Server: srv",
      "Tool: srv__delete",
      `Arguments: ${"a".repeat(5000)}`,
      `Why: ${"w".repeat(5000)}`,
      `What changed: ${"c".repeat(5000)}`,
      "Warning: one.",
      "Warning: two.",
      "Warning: three.",
    ];
    const title = formatApprovalCard(lines, { hash: HASH });
    expect(title.length).toBeLessThanOrEqual(4096);
    expect(title).toContain("Warning: one.");
    expect(title).toContain("Warning: two.");
    expect(title).toContain("Warning: three.");
    expect(title).toContain(`Hash: ${HASH}`);
    expect(title).toContain("Server: srv");
    expect(title).toContain("Tool: srv__delete");
    expect(title.split("\n")).toHaveLength(9);
  });

  test("an outside server card without its own hash prefix keeps its first line whole", () => {
    const lines = [
      "mcp-server demo",
      "Defined in: config.json (your own settings)",
      `Starts: ${"x".repeat(4500)}`,
      "Warning: x",
    ];
    const title = formatApprovalCard(lines);
    expect(title.length).toBeLessThanOrEqual(4096);
    expect(title.split("\n")[0]).toBe("mcp-server demo");
    expect(title).toContain("Warning: x");
    expect(title).toContain("(cut)");
  });
});
