import { sanitizeText, isStrippedFormatCodePoint } from "../core/text-sanitize.ts";
import { scrubStringWithFlag } from "../core/scrub.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import { cleanReason } from "./output.ts";
import type { HookSet, HookUse } from "./set.ts";
import type { NotifyMoment } from "./types.ts";

export const NOTIFY_TITLE_MAX_CHARS = 200;
export const NOTIFY_MAX_PARALLEL = 4;

export interface NotifyEvent {
  readonly event: NotifyMoment;
  readonly session: string;
  readonly project: string;
  readonly status: string;
  readonly title: string;
}

export interface NotifyOptions {
  readonly warn?: (text: string) => void;
  readonly signal?: AbortSignal;
}

type ApprovedNotify = Extract<HookUse, { state: "approved" }>;

function scrubTitle(text: unknown): string {
  const raw = typeof text === "string" ? text : String(text ?? "");
  const scrubbed = scrubStringWithFlag(raw).out;
  const sanitized = sanitizeText(scrubbed);
  let out = "";
  for (const ch of sanitized) {
    const cp = ch.codePointAt(0)!;
    if (isStrippedFormatCodePoint(cp)) continue;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      out += " ";
      continue;
    }
    out += ch;
  }
  const flat = out.replace(/\s+/g, " ").trim();
  if (flat.length <= NOTIFY_TITLE_MAX_CHARS) return flat;
  let cut = flat.slice(0, NOTIFY_TITLE_MAX_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

function payloadFor(event: NotifyEvent): string {
  return JSON.stringify({
    event: event.event,
    session: event.session,
    project: event.project,
    status: event.status,
    title: scrubTitle(event.title),
  });
}

export async function sendNotify(
  set: HookSet,
  launcher: OutsideLauncher,
  event: NotifyEvent,
  opts: NotifyOptions = {},
): Promise<void> {
  const warn = (text: string): void => {
    try {
      opts.warn?.(text);
    } catch {}
  };
  try {
    if (opts.signal?.aborted) return;
    const payload = payloadFor(event);
    const matching = set
      .look("notify", { moment: event.event })
      .filter((use): use is ApprovedNotify => use.state === "approved");
    if (matching.length === 0) return;
    let next = 0;
    const runOne = async (use: ApprovedNotify): Promise<void> => {
      const name = use.hook.item.name;
      if (opts.signal?.aborted) return;
      try {
        await launcher.run(use.hook.item, {
          sessionId: event.session,
          projectRoot: event.project,
          limitMs: use.hook.timeoutMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
          input: payload,
        });
      } catch (e) {
        if (opts.signal?.aborted) return;
        const message = cleanReason(e instanceof Error ? e.message : String(e));
        warn(`The notify hook ${name} failed: ${message}`);
      }
    };
    const worker = async (): Promise<void> => {
      for (;;) {
        if (opts.signal?.aborted) return;
        const index = next++;
        if (index >= matching.length) return;
        await runOne(matching[index]!);
      }
    };
    const count = Math.min(NOTIFY_MAX_PARALLEL, matching.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
  } catch (e) {
    if (!opts.signal?.aborted) {
      const message = cleanReason(e instanceof Error ? e.message : String(e));
      warn(`Notify hooks could not run: ${message}`);
    }
  }
}
