import { draftNoteFor } from "./draft.ts";
import { sanitizeText } from "./sanitize.ts";
import type { ActionHost } from "./actions.ts";
import type { ListItem } from "./listpicker.ts";

export interface LedgerRow {
  id: string;
  kind: "rule" | "decision";
  text: string;
  source: string;
  seq: number;
  turn?: number;
  path?: string;
  topic?: string;
  confirmed?: boolean;
  proposed?: boolean;
}

function clip(text: string, max: number): string {
  const one = sanitizeText(text).replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

function sourceText(e: LedgerRow): string {
  switch (e.source) {
    case "user_message":
      return "from your message";
    case "note_decision":
      return "noted by the agent from your words";
    case "auto_extract":
      return "picked out at compaction";
    case "slash":
      return e.kind === "rule" ? "set with /rule" : "set with /decide";
    case "instruction_file":
      return `from ${clip(e.path ?? "a project file", 60)}`;
    case "tool_output":
      return `found in ${clip(e.path ?? "a tool result", 60)}`;
    default:
      return clip(e.source, 30);
  }
}

export function ledgerItems(entries: readonly LedgerRow[]): ListItem[] {
  return entries.map((e) => {
    if (e.proposed === true) {
      return {
        value: e.id,
        label: `${e.id} ? "${clip(e.text, 90)}"`,
        detail: `${sourceText(e)} · ${e.turn !== undefined ? `turn ${e.turn}` : `#${e.seq}`} · proposed, not pinned`,
        group: "proposed",
      };
    }
    return {
      value: e.id,
      label: `${e.id}${e.confirmed === true ? " ✓" : ""} "${clip(e.text, 90)}"`,
      detail: `${sourceText(e)} · ${e.turn !== undefined ? `turn ${e.turn}` : `#${e.seq}`}${e.confirmed === true ? " · confirmed" : ""}`,
      group: e.kind === "rule" ? "rules" : "decisions",
    };
  });
}

export function entryActions(e: LedgerRow): ListItem[] {
  if (e.proposed === true) {
    return [
      { value: "confirm", label: "confirm", detail: "pin it as a rule from the next turn" },
      { value: "remove", label: "dismiss", detail: "drop it; it won't be proposed again" },
      { value: "back", label: "back to the list" },
    ];
  }
  const fromFile = e.source === "instruction_file";
  return [
    {
      value: "confirm",
      label: e.confirmed === true ? "confirmed" : "confirm",
      detail: "you stand by this entry",
      ...(e.confirmed === true ? { disabled: true } : {}),
    },
    {
      value: "remove",
      label: "remove",
      detail: fromFile ? `edit ${clip(e.path ?? "the project file", 60)} to remove it` : "stop pinning it from the next turn",
      ...(fromFile ? { disabled: true } : {}),
    },
    { value: "back", label: "back to the list" },
  ];
}

export class LedgerFlow {
  private h: ActionHost;

  constructor(h: ActionHost) {
    this.h = h;
  }

  async open(): Promise<void> {
    if (this.h.isDraft()) {
      this.h.note(draftNoteFor("/rules"));
      return;
    }
    this.h.list.begin("rules");
    this.h.openList();
    this.h.paint();
    let entries: LedgerRow[];
    try {
      entries = (await this.h.client.request<{ entries: LedgerRow[] }>("ledger.list", { sessionId: this.h.sid() })).entries;
    } catch (e) {
      this.h.list.fail(`rules failed: ${e instanceof Error ? e.message : String(e)}`);
      this.h.paint();
      return;
    }
    if (entries.length === 0) {
      this.h.list.fail("no pinned rules or decisions");
      this.h.paint();
      return;
    }
    this.h.list.show({
      title: "pinned rules and decisions",
      items: ledgerItems(entries),
      hint: entries.some((e) => e.proposed === true) ? "enter confirm, remove or dismiss · esc close" : "enter confirm or remove · esc close",
      onPick: (id) => {
        const entry = entries.find((e) => e.id === id);
        if (entry) this.manage(entry);
      },
    });
    this.h.openList();
    this.h.paint();
  }

  private manage(e: LedgerRow): void {
    this.h.list.show({
      title: `${e.id} ${e.kind}: "${clip(e.text, 70)}"`,
      items: entryActions(e),
      onPick: (action) => void this.act(e, action).catch((err) => this.h.fail("rules", err)),
    });
    this.h.openList();
    this.h.paint();
  }

  private async act(e: LedgerRow, action: string): Promise<void> {
    if (action === "confirm") {
      await this.h.client.request("ledger.confirm", { sessionId: this.h.sid(), id: e.id });
      this.h.note(e.proposed === true ? `pinned ${e.id}` : `confirmed ${e.id}`);
    } else if (action === "remove") {
      await this.h.client.request("ledger.remove", { sessionId: this.h.sid(), id: e.id });
      this.h.note(e.proposed === true ? `dismissed ${e.id}` : `removed ${e.id}; it is no longer pinned from the next turn`);
    }
    await this.open();
  }
}
