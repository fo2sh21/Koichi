import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderEntry } from "../src/context/ledger/ledger.ts";
import { addLedgerEntry, readLedger, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { ingestTranscriptItems, loadTranscriptItem } from "../src/core/transcript.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { buildProvenance } from "../src/daemon/sessions/provenance.ts";
import { projectTranscriptAppend } from "../src/daemon/project-transcript.ts";
import { argHash, denialNote, denialReason, recordDenial } from "../src/gateway/grants.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { SkillSettingsStore, skillSettingsPath } from "../src/skills/settings-store.ts";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "program-log-"));
  roots.push(dir);
  return dir;
}

function ctxFor(name: string): ConnectionContext {
  return {
    connectionId: "c",
    channel: "pipe",
    client: { clientId: "c1", name, kind: "agent", actsAsUser: true, scopes: ["read", "operate", "approve", "admin"], projects: [] },
  } as unknown as ConnectionContext;
}

const programApprover = { clientId: "c1", name: "editor", kind: "agent" as const, actsAsUser: true, scopes: ["admin"] };

describe("connected program logging", () => {
  test("provenance is human and names the program", () => {
    expect(buildProvenance(ctxFor("editor"), {})).toMatchObject({ kind: "agent", human: true, program: "editor" });
  });

  test("denials name the program and old stored denials still read", () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const args = { path: join(dir, "x.txt"), content: "x" };
      recordDenial(
        db,
        "r",
        {
          tool: "write_file",
          grantKey: "write_file",
          argHash: argHash("write_file", args),
          registryVersion: "v",
          note: "not now",
          human: true,
          program: "editor",
        },
        "user",
      );
      const note = denialNote(db, "r", "write_file", argHash("write_file", args));
      expect(note).toMatchObject({ note: "not now", human: true, program: "editor" });
      expect(denialReason(note)).toBe("denied by editor, acting for the user: not now");
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", { path: "y" }), registryVersion: "v", human: true, program: "editor" },
        "user",
      );
      expect(denialReason(denialNote(db, "r", "write_file", argHash("write_file", { path: "y" })))).toContain(
        "denied by editor, acting for the user.",
      );
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", { path: "z" }), registryVersion: "v", note: "old", human: true },
        "user",
      );
      expect(denialReason(denialNote(db, "r", "write_file", argHash("write_file", { path: "z" })))).toBe("denied by the user: old");
    } finally {
      db.close();
    }
  });

  test("ledger entries and events carry the program name", () => {
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const added = addLedgerEntry(db, "r", { runId: "r" }, { kind: "rule", text: "never push", source: "user_message", seq: 1, program: "editor" });
      expect(renderEntry(added.entry)).toContain("set by editor, acting for the user");
      expect(readLedger(db, { runId: "r" }).active[0]?.program).toBe("editor");
      retireLedgerEntry(db, "r", { runId: "r" }, added.entry.id, "user", "editor");
      const retired = readRun(db, "r").filter((e) => e.kind === "constraint.retired").at(-1)!;
      expect(JSON.parse(retired.payload)).toMatchObject({ id: added.entry.id, by: "user", program: "editor" });
    } finally {
      db.close();
    }
  });

  test("outside approvals, allowed tools and skill settings store the program", () => {
    const dir = makeDir();
    const item = outsideItem("mcp-server", "docs", { command: "node" }, { layer: "user", definedIn: "config.json" });
    const seen = inspectItem(item, { projectRoot: dir });
    const approval = new OutsideApprovals(join(dir, "outside")).approve(item, seen, programApprover);
    expect(approval.by).toMatchObject({ name: "editor", program: "editor" });
    expect(readFileSync(join(dir, "outside", "outside-approvals.json"), "utf8")).toContain('"program": "editor"');
    openAllowedTools(join(dir, "allowed")).allow({ tool: "t", defHash: "h", by: { ...programApprover, projects: [] } });
    expect(readFileSync(join(dir, "allowed", "mcp", "allowed.json"), "utf8")).toContain('"program": "editor"');
    const settings = new SkillSettingsStore(join(dir, "settings"));
    settings.set({ layer: "user", name: "a" }, { pinned: true }, programApprover);
    expect(readFileSync(skillSettingsPath(join(dir, "settings")), "utf8")).toContain('"program": "editor"');
  });

  test("a transcript stores the program for the user's message", () => {
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const entries = [{ source: "user" as const, item: { kind: "user_text" as const, text: "hello" } }];
      const stored = ingestTranscriptItems(db, entries, [{ text: "hello", origin: "human", program: "editor" }]);
      expect(stored.meta[0]?.program).toBe("editor");
      const ev = appendEvent(db, "r", "transcript.append", { items: stored.meta }, { actor: "kernel" });
      const items = projectTranscriptAppend(ev, { items: stored.meta }, { loadBlob: (ref) => loadTranscriptItem(db, ref) });
      expect(items).toMatchObject([{ type: "user_message", text: "hello", program: "editor" }]);
    } finally {
      db.close();
    }
  });
});
