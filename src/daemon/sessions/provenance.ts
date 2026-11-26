import type { ConnectionContext } from "../connection.ts";
import type { PendingAsk } from "./store.ts";

export interface AnswerProvenance {
  clientId: string;
  kind: "human" | "agent";
  channel: "pipe" | "stdio";
  human: boolean;
  via?: string;
  autoApprovedBy?: "exec-policy";
}

export function buildProvenance(
  ctx: ConnectionContext,
  opts: { via?: string; autoApprovedBy?: "exec-policy" },
): AnswerProvenance {
  const kind = ctx.client?.kind ?? "agent";
  const human = kind === "human" && opts.autoApprovedBy === undefined;
  return {
    clientId: ctx.client?.clientId ?? `daemon:${ctx.connectionId}`,
    kind,
    channel: ctx.channel,
    human,
    ...(opts.via !== undefined ? { via: opts.via } : {}),
    ...(opts.autoApprovedBy !== undefined ? { autoApprovedBy: opts.autoApprovedBy } : {}),
  };
}

export function answererId(ctx: ConnectionContext, askId: string): string {
  if (ctx.client) return `client:${ctx.client.clientId}:${askId}`;
  return `daemon:${ctx.connectionId}:${askId}`;
}

const HUMAN_ONLY_ASK_SCOPES: ReadonlySet<string> = new Set(["always_ask_class", "outside_root"]);

export function isHumanOnlyAsk(pend: PendingAsk): boolean {
  if (pend.kind === "ask_node") return true;
  if (pend.kind !== "tool") return false;
  return pend.askScope !== undefined && HUMAN_ONLY_ASK_SCOPES.has(pend.askScope);
}
