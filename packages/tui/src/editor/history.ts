export class PromptHistory {
  private entries: string[] = [];
  private index = -1;
  private draft = "";

  get size(): number {
    return this.entries.length;
  }

  seed(texts: string[]): void {
    for (const text of texts) {
      const trimmed = text.trim();
      if (trimmed.length === 0) continue;
      if (this.entries[this.entries.length - 1] === trimmed) continue;
      this.entries.push(trimmed);
    }
    this.index = -1;
    this.draft = "";
  }

  push(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    if (this.entries[this.entries.length - 1] === trimmed) {
      this.index = -1;
      this.draft = "";
      return;
    }
    this.entries.push(trimmed);
    this.index = -1;
    this.draft = "";
  }

  recallUp(current: string): string | null {
    if (this.entries.length === 0) return null;
    if (this.index === -1) {
      this.draft = current;
      this.index = this.entries.length - 1;
      return this.entries[this.index]!;
    }
    if (this.index > 0) {
      this.index--;
      return this.entries[this.index]!;
    }
    return this.entries[this.index]!;
  }

  recallDown(): string | null {
    if (this.index === -1) return null;
    if (this.index < this.entries.length - 1) {
      this.index++;
      return this.entries[this.index]!;
    }
    this.index = -1;
    return this.draft;
  }

  isBrowsing(): boolean {
    return this.index !== -1;
  }

  resetNavigation(): void {
    this.index = -1;
  }

  search(query: string): string[] {
    const out: string[] = [];
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!;
      if (entry.includes(query)) out.push(entry);
    }
    return out;
  }
}
