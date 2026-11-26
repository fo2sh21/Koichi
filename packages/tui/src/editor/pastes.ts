import { decodePasteBytes, stripAnsiSequences } from "@opentui/core";

const MARKER = /\[pasted (\d+) lines #(\d+)\]/g;
const PASTED_CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function cleanPastedBytes(bytes: Uint8Array): string {
  return stripAnsiSequences(decodePasteBytes(bytes)).replace(PASTED_CONTROL_CHARS, "");
}

export class PasteStore {
  private nextId = 1;
  private texts = new Map<number, string>();

  collapse(text: string): { insert: string; marker: string | null } {
    const lines = text.split("\n").length;
    if (lines <= 20 && text.length <= 2000) return { insert: text, marker: null };
    const id = this.nextId++;
    this.texts.set(id, text);
    const marker = `[pasted ${lines} lines #${id}]`;
    return { insert: marker, marker };
  }

  expand(text: string): string {
    MARKER.lastIndex = 0;
    return text.replace(MARKER, (_m, _lines: string, id: string) => {
      const body = this.texts.get(Number(id));
      return body ?? _m;
    });
  }

  prune(text: string): void {
    MARKER.lastIndex = 0;
    const live = new Set<number>();
    let m: RegExpExecArray | null;
    while ((m = MARKER.exec(text)) !== null) live.add(Number(m[2]));
    for (const id of [...this.texts.keys()]) {
      if (!live.has(id)) this.texts.delete(id);
    }
  }

  get size(): number {
    return this.texts.size;
  }
}

export function countLines(text: string): number {
  return text.split("\n").length;
}
