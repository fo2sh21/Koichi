export type HistorySearchAction =
  | { type: "close" }
  | { type: "recall"; text: string }
  | { type: "update" };

export interface SearchKey {
  name: string;
  sequence: string;
  ctrl?: boolean;
  meta?: boolean;
}

export class HistorySearch {
  open = false;
  query = "";
  highlighted = 0;

  begin(): void {
    this.open = true;
    this.query = "";
    this.highlighted = 0;
  }

  key(key: SearchKey, matches: string[]): HistorySearchAction {
    if (key.name === "escape") return { type: "close" };
    if (key.name === "up") {
      if (matches.length > 0) this.highlighted = (this.highlighted + matches.length - 1) % matches.length;
      return { type: "update" };
    }
    if (key.name === "down") {
      if (matches.length > 0) this.highlighted = (this.highlighted + 1) % matches.length;
      return { type: "update" };
    }
    if (key.name === "return") {
      const pick = matches[Math.min(this.highlighted, matches.length - 1)];
      if (pick !== undefined) return { type: "recall", text: pick };
      return { type: "close" };
    }
    if (key.name === "backspace") {
      this.query = this.query.slice(0, -1);
      this.highlighted = 0;
      return { type: "update" };
    }
    if (key.sequence.length === 1 && !key.ctrl && !key.meta) {
      this.query += key.sequence;
      this.highlighted = 0;
      return { type: "update" };
    }
    return { type: "update" };
  }
}
