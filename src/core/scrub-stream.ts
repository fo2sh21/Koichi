import { HOME_DIR } from "./scrub-home.ts";
import type { JsonHoldInfo } from "./scrub-json-fields.ts";
import type { PatternHoldInfo } from "./scrub-pattern-hold.ts";
import { PemHold, findUnclosedPemHeader } from "./scrub-pem-hold.ts";

const PEM_MARKER = "[REDACTED:VALUE]";

const DEFAULT_STREAM_TAIL = 128;
const LARGE_TAIL_CHARS = 16 * 1024;
export const MAX_HOLD_CHARS = 64 * 1024;

export interface ReplacementSpan {
  start: number;
  end: number;
  replacement: string;
  contextStart?: number;
}

export interface StreamScrubberDeps {
  collectAllSpans: (
    text: string,
    prevIsWord: boolean,
    atEnd?: boolean,
  ) => { spans: ReplacementSpan[]; hasSecret: boolean; holdFrom?: number | null; hold?: JsonHoldInfo | PatternHoldInfo | null };
  renderPrefix: (text: string, spans: readonly ReplacementSpan[], limit: number) => string;
  getMaxLoadedSecretLength: () => number;
  secretEndAroundHeader: (text: string, start: number) => number;
}

type HoldKind = JsonHoldInfo["kind"];

interface HoldParser {
  kind: HoldKind;
  escape: boolean;
  inString: boolean;
  stack: string[];
}

interface HoldState {
  kind: "json";
  header: string;
  chunks: string[];
  len: number;
  parser: HoldParser;
  skipping: boolean;
  closeEmit: string;
  stripPrefixLen: number;
}

interface WsHoldState {
  kind: "ws";
  keyPrefix: string;
  prevIsWordBefore: boolean;
}

interface PatternHoldState {
  kind: "pattern";
  allowed: Set<number>;
  len: number;
  skipping: boolean;
  lastIsWord: boolean;
}

function advanceHoldParser(parser: HoldParser, text: string): number {
  if (parser.kind === "string") {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (parser.escape) {
        parser.escape = false;
        continue;
      }
      if (c === 92) parser.escape = true;
      else if (c === 34) return i;
    }
    return -1;
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (parser.inString) {
      if (parser.escape) parser.escape = false;
      else if (c === 92) parser.escape = true;
      else if (c === 34) parser.inString = false;
      continue;
    }
    if (c === 34) parser.inString = true;
    else if (c === 123) parser.stack.push("}");
    else if (c === 91) parser.stack.push("]");
    else if (c === 125 || c === 93) {
      parser.stack.pop();
      if (parser.stack.length === 0) return i;
    }
  }
  return -1;
}

export function createStreamScrubberClass(deps: StreamScrubberDeps) {
  return class StreamScrubber {
    private buf = "";
    private prevIsWord = false;
    private hold: HoldState | WsHoldState | PatternHoldState | PemHold | null = null;
    private heldPrevIsWord = false;
    private scanAt = 0;

    push(chunk: string): string {
      if (chunk.length === 0) return "";
      if (this.hold) {
        if (this.hold.kind === "json") return this.feedHold(chunk);
        if (this.hold.kind === "ws") return this.feedWsHold(chunk);
        if (this.hold.kind === "pattern") return this.feedPatternHold(chunk);
        return this.feedPemHold(chunk);
      }
      this.buf += chunk;
      // Cover 9x expansion for doubly percent-encoded loaded secrets.
      const tailLen = Math.max(DEFAULT_STREAM_TAIL, deps.getMaxLoadedSecretLength() * 9, HOME_DIR.length);
      if (this.buf.length <= tailLen || this.buf.length < this.scanAt) return "";
      const out = this.scanBuffer(tailLen);
      // A long loaded secret makes the tail huge; rescanning all of it on every small push would be quadratic.
      this.scanAt = tailLen > LARGE_TAIL_CHARS ? this.buf.length + tailLen : 0;
      return out;
    }

    private scanBuffer(tailLen: number): string {
      let cut = this.buf.length - tailLen;
      if (cut > 0 && cut < this.buf.length) {
        const prev = this.buf.charCodeAt(cut - 1);
        const next = this.buf.charCodeAt(cut);
        if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
          cut--;
        }
      }
      if (cut <= 0) return "";

      const { spans, holdFrom, hold } = deps.collectAllSpans(this.buf, this.prevIsWord);
      const pem = findUnclosedPemHeader(this.buf, deps.secretEndAroundHeader);
      if (pem && pem.start < cut && !(hold && hold.kind !== "pattern" && holdFrom !== undefined && holdFrom !== null && holdFrom < cut)) {
        const out = deps.renderPrefix(this.buf, spans, pem.start);
        const prevBefore = pem.start > 0 ? /\w/.test(this.buf[pem.start - 1]!) : this.prevIsWord;
        const seg = this.buf.slice(pem.start + pem.length);
        this.buf = "";
        this.prevIsWord = prevBefore;
        return out + PEM_MARKER + this.enterPemHold(seg);
      }
      if (hold && holdFrom !== undefined && holdFrom !== null && holdFrom < cut) {
        const prevBefore = holdFrom > 0 ? /\w/.test(this.buf[holdFrom - 1]!) : this.prevIsWord;
        const seg = this.buf.slice(holdFrom);
        if (hold.kind === "ws") {
          const fullOut = deps.renderPrefix(this.buf, spans, this.buf.length);
          this.buf = "";
          this.prevIsWord = false;
          this.hold = { kind: "ws", keyPrefix: hold.keyPrefix ?? "", prevIsWordBefore: prevBefore };
          return fullOut;
        }
        const out = deps.renderPrefix(this.buf, spans, holdFrom);
        this.buf = "";
        this.prevIsWord = prevBefore;
        if (hold.kind === "pattern") return out + this.enterPatternHold(seg, hold);
        return out + this.enterHold(seg, hold.valueStart - holdFrom, hold, prevBefore);
      }
      if (holdFrom !== undefined && holdFrom !== null && holdFrom < cut) {
        cut = holdFrom;
      }
      for (const s of spans) {
        const ctxStart = s.contextStart ?? s.start;
        if (ctxStart < cut && s.end > cut) {
          if (s.end === this.buf.length && s.contextStart === undefined) {
            cut = s.start;
            break;
          }
          cut = s.end;
        }
      }
      if (holdFrom !== undefined && holdFrom !== null && holdFrom < cut) {
        cut = holdFrom;
      }
      if (pem && pem.start < cut) {
        cut = pem.start;
      }
      if (cut <= 0) return "";

      const out = deps.renderPrefix(this.buf, spans, cut);
      this.prevIsWord = /\w/.test(this.buf[cut - 1]!);
      this.buf = this.buf.slice(cut);
      return out;
    }

    private enterPemHold(seg: string): string {
      const hold = new PemHold();
      const res = hold.feed(seg);
      if (!res.done) {
        this.hold = hold;
        return "";
      }
      this.prevIsWord = false;
      return res.replay ? this.push(res.replay) : "";
    }

    private feedPemHold(chunk: string): string {
      const hold = this.hold as PemHold;
      const res = hold.feed(chunk);
      if (!res.done) return "";
      this.hold = null;
      this.prevIsWord = false;
      return res.replay ? this.push(res.replay) : "";
    }

    private enterHold(seg: string, rel: number, hold: JsonHoldInfo, prevBefore: boolean): string {
      const isString = hold.kind === "string";
      const header = seg.slice(0, rel + (isString ? 1 : 0));
      const parser: HoldParser = {
        kind: hold.kind,
        escape: false,
        inString: false,
        stack: hold.kind === "string" ? [] : [hold.kind === "array" ? "]" : "}"],
      };
      advanceHoldParser(parser, seg.slice(rel + 1));
      this.heldPrevIsWord = prevBefore;
      this.hold = {
        kind: "json",
        header,
        chunks: [seg],
        len: seg.length,
        parser,
        skipping: false,
        closeEmit: isString ? '"' : "",
        stripPrefixLen: 0,
      };
      if (seg.length > MAX_HOLD_CHARS) {
        this.hold.chunks = [];
        this.hold.len = 0;
        this.hold.skipping = true;
        this.prevIsWord = false;
        return header + "[REDACTED]";
      }
      return "";
    }

    private feedWsHold(chunk: string): string {
      const h = this.hold as WsHoldState;
      let i = 0;
      while (i < chunk.length) {
        const c = chunk.charCodeAt(i);
        if (c === 32 || c === 9 || c === 10 || c === 13) i++;
        else break;
      }
      const wsOut = chunk.slice(0, i);
      if (i === chunk.length) return wsOut;
      const ch = chunk[i]!;
      if (ch === '"' || ch === "{" || ch === "[") {
        const isString = ch === '"';
        const kind: HoldParser["kind"] = isString ? "string" : ch === "{" ? "object" : "array";
        const parser: HoldParser = {
          kind,
          escape: false,
          inString: false,
          stack: kind === "string" ? [] : [kind === "array" ? "]" : "}"],
        };
        this.heldPrevIsWord = false;
        this.hold = {
          kind: "json",
          header: h.keyPrefix + (isString ? '"' : ""),
          chunks: [h.keyPrefix + ch],
          len: 1,
          parser,
          skipping: false,
          closeEmit: isString ? '"' : "",
          stripPrefixLen: h.keyPrefix.length,
        };
        const rest = chunk.slice(i + 1);
        return wsOut + (rest ? this.feedHold(rest) : "");
      }
      this.hold = null;
      this.prevIsWord = false;
      return wsOut + this.push(chunk.slice(i));
    }

    private enterPatternHold(seg: string, hold: PatternHoldInfo): string {
      const allowed = new Set<number>();
      for (let i = 0; i < hold.allowed.length; i++) allowed.add(hold.allowed.charCodeAt(i));
      const lastIsWord = seg.length > 0 && /\w/.test(seg[seg.length - 1]!);
      const skipping = seg.length > MAX_HOLD_CHARS;
      this.hold = { kind: "pattern", allowed, len: seg.length, skipping, lastIsWord };
      return skipping ? "[REDACTED:VALUE]" : "";
    }

    private feedPatternHold(chunk: string): string {
      const h = this.hold as PatternHoldState;
      let i = 0;
      while (i < chunk.length && h.allowed.has(chunk.charCodeAt(i))) {
        h.lastIsWord = /\w/.test(chunk[i]!);
        i++;
      }
      if (i < chunk.length) {
        const marker = h.skipping ? "" : "[REDACTED:VALUE]";
        this.hold = null;
        this.prevIsWord = h.lastIsWord;
        return marker + this.push(chunk.slice(i));
      }
      h.len += chunk.length;
      if (!h.skipping && h.len > MAX_HOLD_CHARS) {
        h.skipping = true;
        return "[REDACTED:VALUE]";
      }
      return "";
    }

    private feedHold(chunk: string): string {
      const h = this.hold as HoldState;
      const closeIndex = advanceHoldParser(h.parser, chunk);
      if (h.skipping) {
        if (closeIndex === -1) return "";
        this.hold = null;
        this.prevIsWord = false;
        const suffix = chunk.slice(closeIndex + 1);
        return h.closeEmit + (suffix ? this.push(suffix) : "");
      }
      const consumed = closeIndex === -1 ? chunk.length : closeIndex + 1;
      if (h.len + consumed > MAX_HOLD_CHARS) {
        const emitted = h.header.slice(h.stripPrefixLen) + "[REDACTED]";
        h.chunks = [];
        h.len = 0;
        h.skipping = true;
        this.prevIsWord = false;
        if (closeIndex === -1) return emitted;
        this.hold = null;
        const suffix = chunk.slice(closeIndex + 1);
        return emitted + h.closeEmit + (suffix ? this.push(suffix) : "");
      }
      h.chunks.push(chunk.slice(0, consumed));
      h.len += consumed;
      if (closeIndex === -1) return "";
      const fullHeld = h.chunks.join("");
      this.hold = null;
      const { spans } = deps.collectAllSpans(fullHeld, this.heldPrevIsWord);
      let emitted: string;
      if (h.stripPrefixLen > 0) {
        const plen = h.stripPrefixLen;
        const shifted = spans
          .filter((s) => s.start >= plen)
          .map((s) => ({ ...s, start: s.start - plen, end: s.end - plen }));
        emitted = deps.renderPrefix(fullHeld.slice(plen), shifted, fullHeld.length - plen);
      } else {
        emitted = deps.renderPrefix(fullHeld, spans, fullHeld.length);
      }
      this.prevIsWord = emitted.length > 0 ? /\w/.test(emitted[emitted.length - 1]!) : this.heldPrevIsWord;
      const suffix = chunk.slice(closeIndex + 1);
      return emitted + (suffix ? this.push(suffix) : "");
    }

    flush(): string {
      if (this.hold) {
        const h = this.hold;
        this.hold = null;
        this.buf = "";
        this.prevIsWord = false;
        if (h.kind === "pem") {
          const replay = h.flush();
          if (!replay) return "";
          return this.push(replay) + this.flush();
        }
        if (h.kind === "ws") return "";
        if (h.skipping) return "";
        if (h.kind === "pattern") return "[REDACTED:VALUE]";
        return h.header.slice(h.stripPrefixLen) + "[REDACTED]";
      }
      if (this.buf.length === 0) {
        this.prevIsWord = false;
        return "";
      }
      const { spans } = deps.collectAllSpans(this.buf, this.prevIsWord, true);
      const out = deps.renderPrefix(this.buf, spans, this.buf.length);
      this.buf = "";
      this.prevIsWord = false;
      return out;
    }
  };
}
