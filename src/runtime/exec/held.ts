import type { DaemonClient } from "../../client/types.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { HeldAction, HeldRespondResult } from "../../protocol/held.ts";
import type { ExecApprove } from "./args.ts";
import type { ExecIO } from "./exec.ts";

export interface HeldTurnEnd {
  client: DaemonClient;
  sessionId: string;
  approve: ExecApprove;
  io: ExecIO;
  /** The session's next event item. */
  next(): Promise<Record<string, unknown>>;
  /** Answers a question a running call asks. False when it stays open. */
  answerAsk(item: Record<string, unknown>): Promise<boolean>;
}

async function answerAll(h: HeldTurnEnd, held: HeldAction[]): Promise<void> {
  const open = held.filter((c) => c.state === "waiting" && (h.approve === "deny" || !c.humanOnly));
  // One request takes at most 256 answers.
  for (let i = 0; i < open.length; i += 256) {
    const answers = open.slice(i, i + 256).map((c) => ({ heldId: c.heldId, argHash: c.argHash, decision: h.approve === "deny" ? "no" : "yes" }));
    try {
      await h.client.request<HeldRespondResult>("held.respond", { sessionId: h.sessionId, answers, autoApprovedBy: "exec-policy" });
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code !== ERROR_CODES.forbidden_scope && code !== ERROR_CODES.invalid_state) throw e;
      return;
    }
  }
}

/** Applies the approve policy to what the turn held, waits for the calls it approved, and lists the rest. True when nothing is left to answer. */
export async function settleHeld(h: HeldTurnEnd): Promise<boolean> {
  const list = async (): Promise<HeldAction[]> => (await h.client.request<{ held: HeldAction[] }>("held.list", { sessionId: h.sessionId })).held;
  let held = await list();
  if (h.approve !== "none" && held.length > 0) {
    await answerAll(h, held);
    held = await list();
    while (held.some((c) => c.state === "running")) {
      const item = await h.next();
      if (item["type"] === "ask.opened" && !(await h.answerAsk(item))) return false;
      if (item["type"] !== "turn.ended") continue;
      h.io.stderr(`held call ${String(item["status"])}\n`);
      held = await list();
    }
  }
  if (held.length === 0) return true;
  h.io.stderr(`done, except ${held.length === 1 ? "this call" : `these ${held.length} calls`} held for a person in session ${h.sessionId}:\n`);
  for (const c of held) h.io.stderr(`  ${c.heldId} ${c.title}${c.reason ? ` (${c.reason})` : ""}\n`);
  return false;
}
