const MAX_PEM_HOLD = 64 * 1024;
const MAX_SKIP_LINE = 4096;

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_ANY_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_FULL_RE = /^-----END [A-Z ]*PRIVATE KEY-----$/;
const PEM_END_PREFIX_RE = /^-----END [A-Z ]*PRIVATE KEY-----/;
const PEM_META_RE = /^(?:Proc-Type|DEK-Info):[^\r\n\\]{0,200}$/;
const PEM_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PEM_SAFE_CHARS_RE = /^[A-Za-z0-9+/=:,\- \t]*$/;

export function findUnclosedPemHeader(text: string): { start: number; length: number } | null {
  PEM_END_ANY_RE.lastIndex = 0;
  let afterLastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = PEM_END_ANY_RE.exec(text)) !== null) {
    afterLastEnd = m.index + m[0].length;
  }
  PEM_BEGIN_RE.lastIndex = afterLastEnd;
  const h = PEM_BEGIN_RE.exec(text);
  if (!h) return null;
  return { start: h.index, length: h[0].length };
}

export interface PemHoldResult {
  out: string;
  done: boolean;
  remaining: string;
}

function endTokenEnd(line: string): number {
  const lead = line.length - line.trimStart().length;
  const trimmed = line.slice(lead);
  const m = PEM_END_PREFIX_RE.exec(trimmed);
  if (!m) return -1;
  return lead + m[0].length;
}

export class PemHold {
  readonly kind = "pem" as const;
  private line = "";
  private pending = "";
  private pendingSensitive = false;
  private hasChunk = false;
  private onHeaderLine = true;
  private skipping = false;
  private len = 0;
  private backslashes = 0;

  feed(chunk: string): PemHoldResult {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      this.len++;
      if (!this.skipping && this.len > MAX_PEM_HOLD) {
        this.skipping = true;
        this.pending = "";
        this.pendingSensitive = false;
        this.line = "";
        this.backslashes = 0;
      }
      if (this.backslashes > 0) {
        if (ch === "r" || ch === "n") {
          const delim = "\\".repeat(this.backslashes) + ch;
          this.backslashes = 0;
          const res = this.endLine(this.line, delim);
          this.line = "";
          if (res) return { out: res.out, done: true, remaining: chunk.slice(i + 1) };
          continue;
        }
        if (ch === "\\") {
          this.backslashes++;
          continue;
        }
        this.line += "\\".repeat(this.backslashes);
        this.backslashes = 0;
      }
      if (ch === "\\") {
        this.backslashes = 1;
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        const res = this.endLine(this.line, ch);
        this.line = "";
        if (res) return { out: res.out, done: true, remaining: chunk.slice(i + 1) };
        continue;
      }
      this.line += ch;
      if (this.line.endsWith("PRIVATE KEY-----")) {
        const trimmed = this.line.trimStart();
        if (PEM_END_FULL_RE.test(trimmed)) {
          this.pending = "";
          return { out: "", done: true, remaining: chunk.slice(i + 1) };
        }
      }
      if (this.skipping) {
        if (this.line.length > MAX_SKIP_LINE) this.line = this.line.slice(-256);
        continue;
      }
      if (this.partialLineInvalid()) {
        const out = this.pending + this.line;
        this.pending = "";
        return { out, done: true, remaining: chunk.slice(i + 1) };
      }
    }
    return { out: "", done: false, remaining: "" };
  }

  flush(): string {
    if (this.skipping) return "";
    const trailingSlashes = "\\".repeat(this.backslashes);
    this.backslashes = 0;
    const raw = this.line + trailingSlashes;
    this.line = "";
    if (raw.length > 0) {
      const res = this.endLine(raw, "");
      if (res) return res.out;
    }
    if (this.pendingSensitive) return "";
    const out = this.pending;
    this.pending = "";
    return out;
  }

  private partialLineInvalid(): boolean {
    const s = this.line.trimStart();
    if (s.length === 0) return false;
    if (!PEM_SAFE_CHARS_RE.test(s)) return true;
    if (!/[ \t]/.test(s)) return false;
    return !(s.startsWith("Proc-Type:") || s.startsWith("DEK-Info:") || s.startsWith("-----END "));
  }

  private endLine(raw: string, delim: string): { out: string; done: true } | null {
    if (this.skipping) {
      const end = endTokenEnd(raw);
      if (end !== -1) return { out: raw.slice(end) + delim, done: true };
      return null;
    }
    if (this.onHeaderLine) {
      this.onHeaderLine = false;
      if (raw.trim().length === 0) {
        this.pending += raw + delim;
        return null;
      }
      const out = this.pending + raw + delim;
      this.pending = "";
      return { out, done: true };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      this.pending += raw + delim;
      return null;
    }
    const end = endTokenEnd(raw);
    if (end !== -1) {
      this.pending = "";
      return { out: raw.slice(end) + delim, done: true };
    }
    if (PEM_META_RE.test(trimmed)) {
      this.pending = "";
      this.pendingSensitive = false;
      return null;
    }
    if (PEM_B64_RE.test(trimmed)) {
      const coreLen = trimmed.replace(/=+$/, "").length;
      if (coreLen >= 16) {
        this.hasChunk = true;
        this.pending = "";
        this.pendingSensitive = false;
        return null;
      }
      if (this.hasChunk) {
        this.pending += raw + delim;
        this.pendingSensitive = true;
        return null;
      }
    }
    const out = this.pending + raw + delim;
    this.pending = "";
    return { out, done: true };
  }
}
