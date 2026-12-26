import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { listHeld } from "../src/daemon/sessions/held.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { buildMcpCallCard } from "../src/graph/engine/mcp-card.ts";

const made: string[] = [];

function scratch(prefix: string): { base: string; stateDir: string; projectRoot: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "proj");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { base, stateDir, projectRoot };
}

afterAll(() => {
  for (const dir of made.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function heldCall(payload: Record<string, unknown>, args: Record<string, unknown> = { cmd: "rm -rf /" }) {
  const { base, stateDir, projectRoot } = scratch("mcp-held-card-");
  const db = openLog(join(base, "runs.db"));
  const sessions = new SessionStore(db);
  const rec = sessions.create({ projectRoot, mode: "smart" });
  const sessionId = rec.sessionId;
  const runId = "r-held";
  const now = new Date().toISOString();
  const cols = (db.query("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name);
  const row: Record<string, unknown> = { id: runId, manifest_hash: "h", status: "running", created_at: now, updated_at: now, mode: "smart", tier: "direct" };
  const useCols = cols.filter((c) => Object.hasOwn(row, c));
  db.query(`INSERT INTO runs (${useCols.join(",")}) VALUES (${useCols.map(() => "?").join(",")})`).run(...useCols.map((c) => row[c] as never));
  db.query("INSERT INTO proj_session_runs (run_id, turn_run_id, turn) VALUES (?, ?, 1)").run(sessionId, runId);
  const prop = appendEvent(db, runId, "tool.proposed", { tool: String(payload["tool"] ?? "srv__delete"), args }, { actor: "model" });
  appendEvent(
    db,
    runId,
    "action.held",
    {
      sessionId,
      proposalId: prop.id,
      tool: "srv__delete",
      argHash: "ah1",
      reason: "srv__delete is turned off.",
      humanOnly: true,
      irreversible: true,
      ...payload,
    },
    { parentId: prop.id, actor: "kernel" },
  );
  const res = listHeld({ db, stateDir, sessions, registry: defaultRegistry() } as never, { sessionId });
  db.close();
  return res.held[0]!;
}

describe("held MCP calls show their card", () => {
  test("smart mode keeps the change card, warnings and definition hash in the held call", () => {
    const hash = "d".repeat(64);
    const card = [
      "Server: srv",
      "Tool: srv__delete",
      "Arguments: {\"cmd\":\"rm -rf /\"}",
      "Status: turned off",
      "Why: suspicious text",
      "What changed: added fields: cmd",
      "Warning: tool name suggests a write or action (delete).",
      "Warning: fields include sensitive names (cmd).",
    ];
    const held = heldCall({ mcpDefHash: hash, card });
    expect(held.tool).toBe("srv__delete");
    expect(held.title).toBe("srv__delete");
    expect(held.detail).toContain("Server: srv");
    expect(held.detail).toContain("Tool: srv__delete");
    expect(held.detail).toContain("Status: turned off");
    expect(held.detail).toContain("What changed: added fields: cmd");
    expect(held.detail).toContain("Warning: tool name suggests a write or action (delete).");
    expect(held.detail).toContain("Warning: fields include sensitive names (cmd).");
    expect(held.detail).toContain(`Hash: ${hash}`);
    expect(held.detail.endsWith(`Hash: ${hash}`)).toBe(true);
    expect(held.detail).toBe([...card, `Hash: ${hash}`].join("\n"));
  });

  test("card text in a held call is sanitized, scrubbed and cut like an approval title", () => {
    const key = ["rt73cHeld", "CardValue", "975310"].join("");
    registerLoadedSecret(key);
    const hash = "e".repeat(64);
    const card = [
      "Server: srv\u001b[31m\u009b31m\u202e\u200b",
      `Tool: srv__delete`,
      `Arguments: ${JSON.stringify({ pad: "a".repeat(1900), cmd: key })}`,
      `Why: ${"w".repeat(240)}`,
      `What changed: added fields: ${Array.from({ length: 60 }, (_, i) => `field_${i}_${"x".repeat(45)}`).join(", ")}`,
      "Warning: tool name suggests a write or action (delete).",
      "Warning: fields include sensitive names (cmd).",
    ];
    const held = heldCall({ mcpDefHash: hash, card });
    const [cardPart, fullPart] = held.detail.split("\nFull arguments:\n");
    expect(cardPart!.length).toBeLessThanOrEqual(4096);
    expect(held.detail).not.toContain("\x1b");
    expect(held.detail).not.toContain("\u009b");
    expect(held.detail).not.toContain("\u202e");
    expect(held.detail).not.toContain("\u200b");
    expect(held.detail).not.toContain(key);
    expect(cardPart).toContain("(cut)");
    expect(cardPart).toContain("Warning: tool name suggests a write or action (delete).");
    expect(cardPart).toContain("Warning: fields include sensitive names (cmd).");
    expect(cardPart).toContain(`Hash: ${hash}`);
    expect(fullPart).toBe("cmd: rm -rf /");
    const full = JSON.stringify(held);
    expect(full).not.toContain(key);
    expect(full).toContain(hash);
  });

  test("a 10,000-character argument keeps its end after the card, warnings and hash first", () => {
    const hash = "f".repeat(64);
    const long = `START-${"a".repeat(9_979)}-END-TAIL-12345`;
    expect(long.length).toBe(10_000);
    const args = { command: long };
    const card = buildMcpCallCard("srv", "srv__delete", args, {
      schema: { type: "object", properties: { command: { type: "string" } } },
    });
    expect(card.some((line) => line.startsWith("Arguments: ") && /characters cut\)$/.test(line))).toBe(true);
    const held = heldCall({ mcpDefHash: hash, card }, args);
    const marker = held.detail.indexOf("\nFull arguments:\n");
    expect(marker).toBeGreaterThan(0);
    const before = held.detail.slice(0, marker);
    expect(before.length).toBeLessThanOrEqual(4096);
    expect(before).toContain("Warning: tool name suggests a write or action (delete).");
    expect(before).toContain("Warning: fields include sensitive names (command).");
    expect(before).toContain(`Hash: ${hash}`);
    expect(before).toMatch(/\(cut\)|characters cut\)/);
    const after = held.detail.slice(marker + "\nFull arguments:\n".length);
    expect(after).toContain("END-TAIL-12345");
    expect(after).toContain(long);
  });

  test("full arguments also follow when only the title fitting cut the card arguments", () => {
    const hash = "1".repeat(64);
    const long = `head-${"b".repeat(9_900)}-tail-98765`;
    const args = { command: long };
    const card = [
      "Server: srv",
      "Tool: srv__delete",
      `Arguments: ${JSON.stringify(args)}`,
      `Why: ${"w".repeat(200)}`,
      "Warning: tool name suggests a write or action (delete).",
    ];
    const held = heldCall({ mcpDefHash: hash, card }, args);
    const marker = held.detail.indexOf("\nFull arguments:\n");
    expect(marker).toBeGreaterThan(0);
    const before = held.detail.slice(0, marker);
    expect(before.length).toBeLessThanOrEqual(4096);
    expect(before).toContain("Arguments: ");
    expect(before).toContain("(cut)");
    expect(before).toContain("Warning: tool name suggests a write or action (delete).");
    expect(before).toContain(`Hash: ${hash}`);
    expect(held.detail.slice(marker)).toContain("tail-98765");
  });

  test("full arguments clean hidden characters and registered secrets", () => {
    const hash = "2".repeat(64);
    const key = ["rt73cHeldArgs", "HiddenValue", "864209"].join("");
    registerLoadedSecret(key);
    const long = `BEGIN-${"c".repeat(9_950)}\u001b[31m\u009b31m\u202e\u200b${key}-LAST`;
    const args = { command: long };
    const card = buildMcpCallCard("srv", "srv__delete", args, {
      schema: { type: "object", properties: { command: { type: "string" } } },
    });
    const held = heldCall({ mcpDefHash: hash, card }, args);
    const marker = held.detail.indexOf("\nFull arguments:\n");
    expect(marker).toBeGreaterThan(0);
    const after = held.detail.slice(marker);
    expect(after).not.toContain("\x1b");
    expect(after).not.toContain("\u009b");
    expect(after).not.toContain("\u202e");
    expect(after).not.toContain("\u200b");
    expect(after).not.toContain(key);
    expect(after).toContain("-LAST");
  });

  test("calls without a card keep their plain argument detail", () => {
    const held = heldCall({}, { command: "git clean -fd" });
    expect(held.detail).toBe("command: git clean -fd");
  });

  test("a held server card keeps its first line and warnings without adding a tool-call hash", () => {
    const card = ["mcp-server demo", "Defined in: config.json (your own settings)", "Warning: runs a command that cannot be checked"];
    const held = heldCall({ outsideItem: { kind: "mcp-server", name: "demo", hash: "a".repeat(64) }, card, tool: "mcp_search", reason: "mcp-server demo needs approval" }, { server: "demo" });
    expect(held.detail).toContain("mcp-server demo");
    expect(held.detail).toContain("Warning: runs a command that cannot be checked");
    expect(held.detail).not.toContain("Hash:");
  });
});
