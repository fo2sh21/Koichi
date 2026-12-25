import type { DiffFileInput } from "./diff.ts";

export type DiffSource = "all" | "staged" | "unstaged" | "untracked" | "turn";

export const SOURCE_KEYS: Record<string, DiffSource> = { "1": "all", "2": "staged", "3": "unstaged", "4": "untracked", "5": "turn" };

export type DiffFetch = (source: DiffSource, turnId?: string) => Promise<DiffFileInput[]>;

export type DiffKeyResult = "close" | "changed" | "hunk-next" | "hunk-prev" | "page-up" | "page-down" | "none";

export class DiffViewer {
  open = false;
  loading = false;
  error: string | null = null;
  source: DiffSource = "all";
  files: DiffFileInput[] = [];
  selected = 0;
  version = 0;
  private turnId: string | undefined;
  private seq = 0;
  private fetch: DiffFetch;

  constructor(fetch: DiffFetch) {
    this.fetch = fetch;
  }

  async show(turnId: string | undefined): Promise<void> {
    this.open = true;
    this.turnId = turnId;
    await this.load("all");
  }

  close(): void {
    this.open = false;
    this.seq++;
  }

  current(): DiffFileInput | null {
    return this.files[this.selected] ?? null;
  }

  async load(source: DiffSource): Promise<void> {
    const my = ++this.seq;
    this.source = source;
    this.selected = 0;
    this.files = [];
    this.error = null;
    if (source === "turn" && this.turnId === undefined) {
      this.loading = false;
      this.error = "no turn yet";
      this.version++;
      return;
    }
    this.loading = true;
    this.version++;
    try {
      const files = await this.fetch(source, source === "turn" ? this.turnId : undefined);
      if (my !== this.seq) return;
      this.files = files;
    } catch (e) {
      if (my !== this.seq) return;
      this.error = e instanceof Error ? e.message : String(e);
    }
    this.loading = false;
    this.version++;
  }

  key(key: { name: string; sequence?: string; ctrl?: boolean; meta?: boolean }): { result: DiffKeyResult; reload?: DiffSource } {
    if (key.ctrl || key.meta) return { result: "none" };
    const name = key.name;
    if (name === "escape") return { result: "close" };
    const source = SOURCE_KEYS[name];
    if (source !== undefined) return { result: "changed", reload: source };
    if (name === "r") return { result: "changed", reload: this.source };
    if (name === "up" || name === "k") return this.move(-1);
    if (name === "down" || name === "j") return this.move(1);
    if (name === "n") return { result: "hunk-next" };
    if (name === "p") return { result: "hunk-prev" };
    if (name === "pageup") return { result: "page-up" };
    if (name === "pagedown") return { result: "page-down" };
    return { result: "none" };
  }

  private move(delta: number): { result: DiffKeyResult } {
    const n = this.files.length;
    if (n === 0) return { result: "none" };
    this.selected = (this.selected + delta + n) % n;
    this.version++;
    return { result: "changed" };
  }
}

export function fileLabel(file: DiffFileInput & { added?: number; removed?: number }): string {
  const status = file.status === "added" ? "A" : file.status === "deleted" ? "D" : file.status === "renamed" ? "R" : "M";
  if (file.tooLarge) return `${status} ${file.path} (too large to show)`;
  return `${status} ${file.path} +${file.added ?? 0} -${file.removed ?? 0}`;
}
