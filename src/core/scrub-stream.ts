import { HOME_DIR } from "./scrub-home.ts";

const DEFAULT_STREAM_TAIL = 128;

export interface ReplacementSpan {
  start: number;
  end: number;
  replacement: string;
}

export interface StreamScrubberDeps {
  collectAllSpans: (
    text: string,
    prevIsWord: boolean,
    atEnd?: boolean,
  ) => { spans: ReplacementSpan[]; hasSecret: boolean; holdFrom?: number | null };
  renderPrefix: (text: string, spans: readonly ReplacementSpan[], limit: number) => string;
  getMaxLoadedSecretLength: () => number;
}

export function createStreamScrubberClass(deps: StreamScrubberDeps) {
  return class StreamScrubber {
    private buf = "";
    private prevIsWord = false;

    push(chunk: string): string {
      if (chunk.length === 0) return "";
      this.buf += chunk;
      // Cover 9x expansion for doubly percent-encoded loaded secrets.
      const tailLen = Math.max(DEFAULT_STREAM_TAIL, deps.getMaxLoadedSecretLength() * 9, HOME_DIR.length);
      if (this.buf.length <= tailLen) return "";

      let cut = this.buf.length - tailLen;
      if (cut > 0 && cut < this.buf.length) {
        const prev = this.buf.charCodeAt(cut - 1);
        const next = this.buf.charCodeAt(cut);
        if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
          cut--;
        }
      }
      if (cut <= 0) return "";

      const { spans, holdFrom } = deps.collectAllSpans(this.buf, this.prevIsWord);
      if (holdFrom !== undefined && holdFrom !== null && holdFrom < cut) {
        cut = holdFrom;
      }
      for (const s of spans) {
        if (s.start < cut && s.end > cut) {
          cut = s.start;
          break;
        }
      }
      if (cut <= 0) return "";

      const out = deps.renderPrefix(this.buf, spans, cut);
      this.prevIsWord = /\w/.test(this.buf[cut - 1]!);
      this.buf = this.buf.slice(cut);
      return out;
    }

    flush(): string {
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
