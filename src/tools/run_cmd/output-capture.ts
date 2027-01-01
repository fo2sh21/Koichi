import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { scrubSecrets } from "../../core/event-log.ts";
import { StreamScrubber } from "../../core/scrub.ts";
import { stripTerminalEscapes } from "../../core/scrub-probe.ts";
import { LongOutput, storedBytes } from "./long-output.ts";

export const RAW_OUTPUT_CAP = 1 << 20;
const STORED_CAP = 1_000_000;
const SCRUB_BATCH_BYTES = 65_536;

export function collapseCarriageReturns(text: string): string {
  return text
    .replace(/\r+\n/g, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n");
}

export function renderCapturedText(raw: string): string {
  return scrubSecrets(stripTerminalEscapes(collapseCarriageReturns(raw))) as string;
}

export class OutputCapture {
  private totalBytes = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private long: LongOutput | null = null;
  private readonly decoder = new StringDecoder("utf8");
  private readonly scrubber = new StreamScrubber();

  /** Reads a stream, pausing after each scrubbed batch so a flood of output cannot starve the rest of the process. */
  attach(stream: Readable | null, onChunk?: () => void): void {
    stream?.on("data", (chunk: Buffer) => {
      onChunk?.();
      if (!this.add(chunk)) return;
      stream.pause();
      setImmediate(() => stream.resume());
    });
  }

  add(chunk: Buffer): boolean {
    this.totalBytes += chunk.length;
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    if (this.pendingBytes > (this.long === null ? RAW_OUTPUT_CAP : SCRUB_BATCH_BYTES)) {
      this.drain();
      return true;
    }
    return false;
  }

  private drain(): LongOutput {
    this.long ??= new LongOutput();
    const all = Buffer.concat(this.pending);
    for (let i = 0; i < all.length; i += SCRUB_BATCH_BYTES) {
      this.long.push(this.scrubber.push(this.decoder.write(all.subarray(i, i + SCRUB_BATCH_BYTES))));
    }
    this.pending = [];
    this.pendingBytes = 0;
    return this.long;
  }

  finish(): { output: string; truncated: boolean } {
    if (this.long === null) {
      const output = renderCapturedText(Buffer.concat(this.pending).toString("utf8"));
      if (storedBytes(output) <= STORED_CAP) return { output, truncated: false };
    }
    const long = this.drain();
    long.push(this.scrubber.push(this.decoder.end()));
    long.push(this.scrubber.flush());
    return { output: renderCapturedText(long.finish(this.totalBytes).toWellFormed()), truncated: true };
  }
}
