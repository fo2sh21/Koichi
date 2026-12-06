import { draftNoteFor } from "./draft.ts";
import { sanitizeText } from "./sanitize.ts";
import type { ActionHost } from "./actions.ts";
import type { ListItem } from "./listpicker.ts";

interface Flag {
  kind: string;
  tool: string;
}

export interface TimelineCheckpoint {
  checkpointId: string;
  label?: string;
  trigger?: string;
  card?: string;
  branchId?: number;
  expired?: boolean;
  flags?: Flag[];
  verifier?: { ok: boolean; label: string } | null;
}

export interface TimelineBranch {
  branchId: number;
  active: boolean;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  prompt?: string;
  verdict?: { ok: boolean; label: string };
}

export interface TimelineRestore {
  checkpointId: string;
  mode: string;
  fileCount: number;
  undoCheckpointId?: string;
}

export interface Timeline {
  checkpoints: TimelineCheckpoint[];
  branches?: TimelineBranch[];
  restores?: TimelineRestore[];
}

export type FlowKind = "rewind" | "fork";

const MODE_TEXT: Record<string, string> = {
  both: "conversation + files",
  conversation: "conversation only (files stay)",
  files: "files only (conversation stays)",
};

function clip(text: string, max: number): string {
  const one = sanitizeText(text).replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

function branchGroup(b: TimelineBranch | undefined, id: number | undefined): string {
  if (id === undefined || id === 0 || b === undefined) return "current branch";
  const verdict = b.verdict ? ` · ${b.verdict.ok ? "passed" : "failed"} ${b.verdict.label}` : "";
  const prompt = b.prompt ? ` · "${clip(b.prompt, 40)}"` : "";
  return `abandoned #${id} · $${b.costUsd.toFixed(4)} · ${b.tokensIn + b.tokensOut} tok${verdict}${prompt}`;
}

export function timelineItems(t: Timeline, kind: FlowKind): ListItem[] {
  const byId = new Map((t.branches ?? []).map((b) => [b.branchId, b] as const));
  const items: ListItem[] = [];
  const sorted = [...t.checkpoints].sort((a, b) => (a.branchId ?? 0) - (b.branchId ?? 0));
  for (const c of sorted) {
    const badge = c.verifier ? (c.verifier.ok ? " ✓" : " ✗") : "";
    const flags = (c.flags ?? []).length > 0 ? ` ⚠${c.flags!.length}` : "";
    const trigger = c.trigger && c.trigger !== c.label ? ` · ${c.trigger}` : "";
    items.push({
      value: c.checkpointId,
      label: `#${c.checkpointId} ${c.label ?? "checkpoint"}${trigger}${badge}${flags}${c.expired ? " · expired" : ""}`,
      ...(c.card ? { detail: clip(c.card, 120) } : {}),
      group: branchGroup(byId.get(c.branchId ?? 0), c.branchId),
      ...(c.expired && kind === "rewind" ? { disabled: true } : {}),
    });
  }
  if (kind === "rewind") {
    for (const r of t.restores ?? []) {
      items.push({
        value: r.undoCheckpointId !== undefined ? `undo:${r.undoCheckpointId}` : `restore:${r.checkpointId}`,
        label: `restored to #${r.checkpointId} · ${MODE_TEXT[r.mode] ?? r.mode} · ${r.fileCount} file(s)`,
        detail: r.undoCheckpointId !== undefined ? "pick to undo this restore (files)" : "conversation-only restore; nothing to undo on disk",
        group: "restores",
        ...(r.undoCheckpointId === undefined ? { disabled: true } : {}),
      });
    }
  }
  return items;
}

export function previewText(files: { path: string; change: string }[], truncated: boolean): string {
  if (files.length === 0) return "no file changes";
  const shown = files.slice(0, 4).map((f) => `${f.change === "delete" ? "-" : f.change === "recreate" ? "+" : "~"}${f.path}`);
  return `${files.length}${truncated ? "+" : ""} file(s): ${shown.join(" ")}${files.length > 4 ? " …" : ""}`;
}

export interface FlowHost extends ActionHost {
  setComposer?: (text: string) => void;
}

export class RewindFlow {
  private h: FlowHost;

  constructor(h: FlowHost) {
    this.h = h;
  }

  async pick(kind: FlowKind): Promise<void> {
    if (this.h.isDraft()) {
      this.h.note(draftNoteFor(`/${kind}`));
      return;
    }
    this.h.list.begin(kind);
    this.h.openList();
    this.h.paint();
    let t: Timeline;
    try {
      t = await this.h.client.request<Timeline>("rewind.list", { sessionId: this.h.sid() });
    } catch (e) {
      this.h.list.fail(`${kind} failed: ${e instanceof Error ? e.message : String(e)}`);
      this.h.paint();
      return;
    }
    const items = timelineItems(t, kind);
    if (items.length === 0) {
      this.h.list.fail("no checkpoints yet");
      this.h.paint();
      return;
    }
    this.h.list.show({
      title: kind === "rewind" ? "rewind to" : "fork from",
      items,
      hint: "enter choose · esc close",
      onPick: (value) => void this.picked(kind, value).catch((e) => this.h.fail(kind, e)),
    });
    this.h.openList();
    this.h.paint();
  }

  private async picked(kind: FlowKind, value: string): Promise<void> {
    if (value.startsWith("undo:")) {
      await this.rewind(value.slice(5), "files", false);
      return;
    }
    let preview = "";
    try {
      const d = await this.h.client.request<{ files: { path: string; change: string }[]; truncated: boolean }>("checkpoints.diff", {
        sessionId: this.h.sid(),
        checkpointId: value,
      });
      preview = previewText(d.files, d.truncated);
    } catch {
      preview = "file preview unavailable";
    }
    const modes = kind === "rewind" ? ["both", "conversation", "files"] : ["both", "conversation"];
    this.h.list.show({
      title: `${kind} #${value} · ${preview}`,
      items: modes.map((m) => ({ value: m, label: MODE_TEXT[m]!, ...(m === "conversation" ? {} : { detail: preview }) })),
      onPick: (mode) =>
        void (kind === "rewind" ? this.rewind(value, mode, false) : this.fork(value, mode)).catch((e) => this.h.fail(kind, e)),
    });
    this.h.openList();
    this.h.paint();
  }

  private async rewind(checkpointId: string, mode: string, keepExternal: boolean): Promise<void> {
    let res: { flags?: Flag[]; honesty?: string; prompt?: string };
    try {
      res = await this.h.client.request("rewind.apply", {
        sessionId: this.h.sid(),
        checkpointId,
        mode,
        ...(keepExternal ? { keepExternal: true } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!keepExternal && /changed outside the agent/.test(msg)) {
        this.h.list.show({
          title: "files changed outside the agent",
          items: [
            { value: "keep", label: "restore everything except the files you changed" },
            { value: "cancel", label: "cancel" },
          ],
          hint: clip(msg, 160),
          onPick: (v) => {
            if (v === "keep") void this.rewind(checkpointId, mode, true).catch((err) => this.h.fail("rewind", err));
          },
        });
        this.h.openList();
        this.h.paint();
        return;
      }
      throw e;
    }
    this.h.note(this.summary(`rewound to #${checkpointId} (${MODE_TEXT[mode] ?? mode})`, res));
    if (res.prompt !== undefined) this.h.setComposer?.(sanitizeText(res.prompt));
  }

  private async fork(checkpointId: string, mode: string): Promise<void> {
    const res = await this.h.client.request<{ session: { sessionId: string }; carriedTokens: number; flags?: Flag[]; honesty?: string }>(
      "sessions.fork",
      { sessionId: this.h.sid(), checkpointId, mode },
    );
    this.h.created(res.session.sessionId);
    await this.h.switchTo(res.session.sessionId);
    this.h.note(this.summary(`forked from #${checkpointId} · carries ~${res.carriedTokens} tokens`, res));
  }

  private summary(head: string, res: { flags?: Flag[]; honesty?: string }): string {
    const flags = res.flags ?? [];
    if (flags.length === 0) return sanitizeText(head);
    return sanitizeText(`${head} · not undone: ${flags.map((f) => `${f.tool} (${f.kind})`).join(", ")}. ${res.honesty ?? ""}`.trim());
  }
}
