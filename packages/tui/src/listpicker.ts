import { fuzzyScore } from "./fuzzy.ts";

export interface ListItem {
  value: string;
  label: string;
  detail?: string;
  group?: string;
  disabled?: boolean;
  current?: boolean;
}

export interface ListPickerSpec {
  title: string;
  items: ListItem[];
  allowCustom?: boolean;
  hint?: string;
  onPick(value: string): void;
}

export type ListOutcome = { type: "none" } | { type: "changed" } | { type: "close" } | { type: "pick"; value: string };

export class ListPicker {
  open = false;
  spec: ListPickerSpec | null = null;
  filter = "";
  highlighted = 0;
  loading = false;
  error: string | null = null;

  begin(title: string): void {
    this.open = true;
    this.loading = true;
    this.error = null;
    this.spec = { title, items: [], onPick: () => {} };
    this.filter = "";
    this.highlighted = 0;
  }

  show(spec: ListPickerSpec): void {
    this.open = true;
    this.loading = false;
    this.error = null;
    this.spec = spec;
    this.filter = "";
    const cur = spec.items.findIndex((i) => i.current === true);
    this.highlighted = cur >= 0 ? cur : Math.max(0, spec.items.findIndex((i) => i.disabled !== true));
  }

  fail(message: string): void {
    this.loading = false;
    this.error = message;
  }

  close(): void {
    this.open = false;
    this.spec = null;
  }

  visible(): ListItem[] {
    const items = this.spec?.items ?? [];
    const q = this.filter.trim();
    if (q.length === 0) return items;
    const scored: Array<{ item: ListItem; score: number; idx: number }> = [];
    items.forEach((item, idx) => {
      const score = fuzzyScore(q, item.value);
      if (score !== null) scored.push({ item, score, idx });
    });
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return scored.map((s) => s.item);
  }

  selected(): ListItem | null {
    const list = this.visible();
    if (list.length === 0) return null;
    return list[Math.min(this.highlighted, list.length - 1)] ?? null;
  }

  handleKey(key: { name: string; sequence?: string; ctrl?: boolean; meta?: boolean }): ListOutcome {
    if (key.name === "escape") return { type: "close" };
    if (key.name === "up") return this.move(-1);
    if (key.name === "down") return this.move(1);
    if (key.name === "pageup") return this.move(-10);
    if (key.name === "pagedown") return this.move(10);
    if (key.name === "return") {
      const item = this.selected();
      if (item && item.disabled !== true) return { type: "pick", value: item.value };
      const typed = this.filter.trim();
      if (this.spec?.allowCustom === true && typed.length > 0) return { type: "pick", value: typed };
      return { type: "none" };
    }
    if (key.name === "backspace") {
      this.filter = this.filter.slice(0, -1);
      this.highlighted = 0;
      return { type: "changed" };
    }
    if (!key.ctrl && !key.meta && key.sequence && key.sequence.length === 1 && key.sequence >= " ") {
      this.filter += key.sequence;
      this.highlighted = 0;
      return { type: "changed" };
    }
    return { type: "none" };
  }

  private move(delta: number): ListOutcome {
    const n = this.visible().length;
    if (n === 0) return { type: "none" };
    this.highlighted = Math.max(0, Math.min(n - 1, this.highlighted + delta));
    return { type: "changed" };
  }
}
