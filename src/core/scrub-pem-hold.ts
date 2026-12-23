const MAX_PEM_HOLD = 64 * 1024;
const MAX_SEP_UNITS = 64;
const MAX_META_LEN = 200;
const MAX_META_COUNT = 4;
const MAX_END_LEN = 128;
const MIN_CHUNK = 16;

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_ANY_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_SUFFIX_RE = /-----END [A-Z ]*PRIVATE KEY-----$/;
const END_PREFIX = "-----END ";
const META_TARGETS = ["Proc-Type:", "DEK-Info:"] as const;

export function findUnclosedPemHeader(
  text: string,
  secretEndAround: (text: string, start: number) => number = () => -1,
): { start: number; length: number } | null {
  PEM_END_ANY_RE.lastIndex = 0;
  let afterLastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = PEM_END_ANY_RE.exec(text)) !== null) {
    afterLastEnd = m.index + m[0].length;
  }
  PEM_BEGIN_RE.lastIndex = afterLastEnd;
  let h: RegExpExecArray | null;
  while ((h = PEM_BEGIN_RE.exec(text)) !== null) {
    const secretEnd = secretEndAround(text, h.index);
    if (secretEnd === -1) return { start: h.index, length: h[0].length };
    PEM_BEGIN_RE.lastIndex = secretEnd;
  }
  return null;
}

export interface PemHoldResult {
  done: boolean;
  replay: string;
}

function isB64Char(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 43 ||
    c === 47
  );
}

function isSepWs(ch: string, c: number): boolean {
  if (c < 128) return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;
  return /\s/.test(ch);
}

type Phase = "sep" | "b64" | "meta_check" | "meta" | "end";

export class PemHold {
  readonly kind = "pem" as const;
  private phase: Phase = "sep";
  private pending = "";
  private pendingSensitive = false;
  private tok = "";
  private tokCoreLen = 0;
  private tokEqCount = 0;
  private sepUnits = 0;
  private hasChunk = false;
  private hasShort = false;
  private metaCount = 0;
  private metaTarget = 0;
  private metaCheckLen = 0;
  private metaHasDash = false;
  private metaLen = 0;
  private metaRun = 0;
  private headerLeft = -1;
  private headerShorts = 0;
  private endLen = 0;
  private endDashCount = 0;
  private backslashes = 0;
  private len = 0;
  private skipping = false;
  private skipBuf = "";
  private skipDashRun = 0;

  feed(chunk: string): PemHoldResult {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      const c = ch.charCodeAt(0);
      this.len++;

      if (!this.skipping && this.len > MAX_PEM_HOLD) {
        this.enterSkipping();
      }
      if (this.skipping) {
        this.skipBuf += ch;
        if (this.skipBuf.length > 512) this.skipBuf = this.skipBuf.slice(-256);
        if (c === 45) {
          this.skipDashRun++;
          if (this.skipDashRun === 5 && PEM_END_SUFFIX_RE.test(this.skipBuf)) {
            this.skipBuf = "";
            return { done: true, replay: chunk.slice(i + 1) };
          }
        } else {
          this.skipDashRun = 0;
        }
        continue;
      }

      if (this.backslashes > 0) {
        if (c === 114 || c === 110) {
          const delim = "\\".repeat(this.backslashes) + ch;
          this.backslashes = 0;
          if (!this.handleEscapedNewline(delim)) {
            return this.reject(delim, chunk.slice(i + 1));
          }
          continue;
        }
        if (c === 92) {
          this.backslashes++;
          continue;
        }
        const slashes = "\\".repeat(this.backslashes);
        this.backslashes = 0;
        return this.reject(slashes + ch, chunk.slice(i + 1));
      }
      if (c === 92 && this.phase !== "end") {
        this.backslashes = 1;
        continue;
      }

      if (this.phase === "sep") {
        this.stepHeader(c);
        if (isSepWs(ch, c)) {
          this.sepUnits++;
          if (this.sepUnits > MAX_SEP_UNITS) return this.reject(ch, chunk.slice(i + 1));
          this.pending += ch;
          continue;
        }
        if (this.sepUnits === 0) return this.reject(ch, chunk.slice(i + 1));
        if (c === 45) {
          this.phase = "end";
          this.tok = ch;
          this.endLen = 1;
          this.endDashCount = 0;
          continue;
        }
        if (!this.hasChunk && this.metaCount < MAX_META_COUNT && (c === 80 || c === 68)) {
          this.phase = "meta_check";
          this.metaTarget = c === 80 ? 0 : 1;
          this.metaCheckLen = 1;
          this.metaHasDash = false;
          this.tok = ch;
          continue;
        }
        if (isB64Char(c)) {
          this.phase = "b64";
          this.tok = ch;
          this.tokCoreLen = 1;
          this.tokEqCount = 0;
          continue;
        }
        return this.reject(ch, chunk.slice(i + 1));
      }

      if (this.phase === "b64") {
        if (isB64Char(c)) {
          if (this.tokEqCount > 0) return this.reject(ch, chunk.slice(i + 1));
          this.stepHeader(c);
          this.tokCoreLen++;
          this.tok += ch;
          continue;
        }
        if (c === 61) {
          if (this.tokEqCount >= 2 || this.tokCoreLen === 0) return this.reject(ch, chunk.slice(i + 1));
          this.stepHeader(c);
          this.tokEqCount++;
          this.tok += ch;
          continue;
        }
        if (isSepWs(ch, c)) {
          if (!this.finishB64Token(ch)) return this.reject(ch, chunk.slice(i + 1));
          this.stepHeader(c);
          continue;
        }
        return this.reject(ch, chunk.slice(i + 1));
      }

      if (this.phase === "meta_check") {
        const target = META_TARGETS[this.metaTarget]!;
        if (ch === target[this.metaCheckLen]) {
          this.tok += ch;
          this.metaCheckLen++;
          if (c === 45) this.metaHasDash = true;
          if (this.metaCheckLen === target.length) {
            this.phase = "meta";
            this.metaLen = 0;
            this.metaRun = 0;
          }
          continue;
        }
        if (!this.metaHasDash && isB64Char(c)) {
          this.phase = "b64";
          this.tokCoreLen = this.metaCheckLen + 1;
          this.tokEqCount = 0;
          this.tok += ch;
          continue;
        }
        if (!this.metaHasDash && c === 61) {
          this.phase = "b64";
          this.tokCoreLen = this.metaCheckLen;
          this.tokEqCount = 1;
          this.tok += ch;
          continue;
        }
        if (!this.metaHasDash && isSepWs(ch, c)) {
          this.tokCoreLen = this.metaCheckLen;
          this.tokEqCount = 0;
          if (!this.finishB64Token(ch)) return this.reject(ch, chunk.slice(i + 1));
          continue;
        }
        return this.reject(ch, chunk.slice(i + 1));
      }

      if (this.phase === "meta") {
        if (c === 13 || c === 10) {
          this.metaCount++;
          this.pending += this.tok + ch;
          this.tok = "";
          this.phase = "sep";
          this.sepUnits = 1;
          continue;
        }
        this.metaLen++;
        if (this.metaLen > MAX_META_LEN) return this.reject(ch, chunk.slice(i + 1));
        this.tok += ch;
        if (isB64Char(c)) {
          if (++this.metaRun === MIN_CHUNK && /\s/.test(this.tok[this.tok.length - MIN_CHUNK - 1] ?? "")) {
            // Space-joined key: no newline ends the header line, so the first key-length word does.
            this.pending += this.tok.slice(0, -MIN_CHUNK);
            this.tok = this.tok.slice(-MIN_CHUNK);
            this.tokCoreLen = MIN_CHUNK;
            this.tokEqCount = 0;
            this.metaCount++;
            this.metaRun = 0;
            this.headerLeft = MAX_META_LEN - this.metaLen;
            this.phase = "b64";
          }
        } else {
          this.metaRun = 0;
        }
        continue;
      }

      // phase === "end"
      if (this.endLen < END_PREFIX.length) {
        if (ch !== END_PREFIX[this.endLen]) return this.reject(ch, chunk.slice(i + 1));
        this.tok += ch;
        this.endLen++;
        continue;
      }
      if (this.endDashCount > 0) {
        if (c !== 45) return this.reject(ch, chunk.slice(i + 1));
        this.tok += ch;
        this.endDashCount++;
        if (this.endDashCount === 5) {
          this.pending = "";
          this.tok = "";
          return { done: true, replay: chunk.slice(i + 1) };
        }
        continue;
      }
      if (this.endLen > MAX_END_LEN) return this.reject(ch, chunk.slice(i + 1));
      if ((c >= 65 && c <= 90) || c === 32) {
        this.tok += ch;
        this.endLen++;
        continue;
      }
      if (c === 45 && this.tok.endsWith("PRIVATE KEY")) {
        this.tok += ch;
        this.endDashCount = 1;
        continue;
      }
      return this.reject(ch, chunk.slice(i + 1));
    }
    return { done: false, replay: "" };
  }

  flush(): string {
    if (this.skipping) return "";
    const trailingSlashes = "\\".repeat(this.backslashes);
    this.backslashes = 0;
    if (trailingSlashes.length > 0) {
      const replay = this.takeUnmatched() + trailingSlashes;
      return replay;
    }
    if (this.phase === "b64" && (this.tokCoreLen >= 16 || this.headerShorts === 0)) {
      if (this.tokCoreLen >= 16 && !this.hasShort) {
        this.pending = "";
        this.tok = "";
        return "";
      }
      if (this.hasChunk && !this.hasShort && this.tokCoreLen >= 1 && this.tokCoreLen <= 15) {
        this.pending = "";
        this.tok = "";
        return "";
      }
    }
    if (this.phase === "sep" && this.pendingSensitive) {
      this.pending = "";
      this.tok = "";
      return "";
    }
    const replay = this.pending + this.tok;
    this.pending = "";
    this.tok = "";
    return replay;
  }

  private enterSkipping(): void {
    this.skipping = true;
    this.skipBuf = this.phase === "end" ? this.tok.slice(-256) : "";
    this.skipDashRun = 0;
    for (let j = this.skipBuf.length - 1; j >= 0 && this.skipBuf.charCodeAt(j) === 45; j--) {
      this.skipDashRun++;
    }
    this.pending = "";
    this.pendingSensitive = false;
    this.tok = "";
    this.backslashes = 0;
  }

  private handleEscapedNewline(delim: string): boolean {
    if (this.phase === "sep") {
      this.headerLeft = -1;
      this.sepUnits++;
      if (this.sepUnits > MAX_SEP_UNITS) return false;
      this.pending += delim;
      return true;
    }
    if (this.phase === "meta") {
      this.metaCount++;
      this.pending += this.tok + delim;
      this.tok = "";
      this.phase = "sep";
      this.sepUnits = 1;
      return true;
    }
    if (this.phase === "meta_check") {
      if (this.metaHasDash) return false;
      this.tokCoreLen = this.metaCheckLen;
      this.tokEqCount = 0;
      return this.finishB64Token(delim);
    }
    if (this.phase === "b64") {
      const ok = this.finishB64Token(delim);
      this.headerLeft = -1;
      return ok;
    }
    return false;
  }

  private stepHeader(c: number): void {
    if (this.headerLeft >= 0) this.headerLeft = c === 13 || c === 10 ? -1 : this.headerLeft - 1;
  }

  private finishB64Token(delim: string): boolean {
    if (this.hasShort) return false;
    if (this.tokCoreLen >= 16) {
      this.hasChunk = true;
      this.headerShorts = 0;
      this.pending = delim;
      this.pendingSensitive = false;
      this.tok = "";
      this.tokCoreLen = 0;
      this.tokEqCount = 0;
      this.phase = "sep";
      this.sepUnits = 1;
      return true;
    }
    if (this.hasChunk && this.tokCoreLen >= 1) {
      // Whole-text matching lets a space-joined header line run on over short words, so key lines may still follow.
      if (this.headerLeft >= 0) this.headerShorts++;
      else this.hasShort = true;
      this.pending += this.tok + delim;
      this.pendingSensitive = this.headerShorts + (this.hasShort ? 1 : 0) === 1;
      this.tok = "";
      this.tokCoreLen = 0;
      this.tokEqCount = 0;
      this.phase = "sep";
      this.sepUnits = 1;
      return true;
    }
    return false;
  }

  private reject(extra: string, remaining: string): PemHoldResult {
    return { done: true, replay: this.takeUnmatched() + extra + remaining };
  }

  // A key line of 16+ characters is already part of the key, whatever character ends it.
  private takeUnmatched(): string {
    const matched = this.phase === "b64" && this.tokCoreLen >= 16 && !this.hasShort;
    const out = matched ? "" : this.pending + this.tok;
    this.pending = "";
    this.tok = "";
    return out;
  }
}
