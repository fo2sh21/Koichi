export interface AtMatch {
  insert: string;
  suffix: string;
}

const AT_PATTERN = /@([^\s@#]*)(#[^\s@]*)?$/;

export function parseAtPrefix(beforeCursor: string): { prefix: string; suffix: string; start: number } | null {
  const m = AT_PATTERN.exec(beforeCursor);
  if (!m) return null;
  return { prefix: m[1] ?? "", suffix: m[2] ?? "", start: m.index };
}

export class AtCompleter {
  private seq = 0;
  private lastPrefix: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  completions: string[] = [];
  highlighted = 0;
  open = false;
  version = 0;
  private fetch: (prefix: string) => Promise<string[]>;
  private onDone: (() => void) | undefined;

  constructor(fetch: (prefix: string) => Promise<string[]>, onDone?: () => void) {
    this.fetch = fetch;
    this.onDone = onDone;
  }

  type(prefix: string | null): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (prefix === null) {
      this.open = false;
      this.completions = [];
      this.lastPrefix = null;
      return;
    }
    this.lastPrefix = prefix;
    this.timer = setTimeout(() => void this.load(prefix), 80);
  }

  flush(prefix: string | null): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (prefix === null) {
      this.open = false;
      this.completions = [];
      return Promise.resolve();
    }
    return this.load(prefix);
  }

  private async load(prefix: string): Promise<void> {
    const my = ++this.seq;
    let results: string[];
    try {
      results = await this.fetch(prefix);
    } catch {
      return;
    }
    if (my !== this.seq || this.lastPrefix !== prefix) return;
    this.completions = results.slice(0, 10);
    this.highlighted = 0;
    this.open = this.completions.length > 0;
    this.version++;
    this.onDone?.();
  }

  move(delta: number): void {
    if (!this.open || this.completions.length === 0) return;
    const n = this.completions.length;
    this.highlighted = (this.highlighted + delta + n) % n;
  }

  current(): string | null {
    if (!this.open) return null;
    return this.completions[this.highlighted] ?? null;
  }

  close(): void {
    this.open = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
