import type { ConnectionContext } from "../connection.ts";
import type { PromptOrigin } from "../../graph/engine/types.ts";
import type { PendingAsk } from "./store.ts";

export function promptOrigin(ctx?: Pick<ConnectionContext, "client">): PromptOrigin {
  return ctx?.client?.kind === "agent" ? "agent" : "human";
}

export interface AnswerProvenance {
  clientId: string | null;
  kind: "human" | "agent" | null;
  channel: "pipe" | "stdio";
  human: boolean;
  via?: string;
  autoApprovedBy?: "exec-policy";
}

export function buildProvenance(
  ctx: ConnectionContext,
  opts: { via?: string; autoApprovedBy?: "exec-policy" },
): AnswerProvenance {
  const kind = ctx.client?.kind ?? null;
  const autoApprovedBy = ctx.client?.kind === "agent" ? undefined : opts.autoApprovedBy;
  const human = kind !== "agent" && autoApprovedBy === undefined;
  return {
    clientId: ctx.client?.clientId ?? null,
    kind,
    channel: ctx.channel,
    human,
    ...(opts.via !== undefined ? { via: opts.via } : {}),
    ...(autoApprovedBy !== undefined ? { autoApprovedBy } : {}),
  };
}

export function answererId(ctx: ConnectionContext, askId: string): string {
  if (ctx.client) return `client:${ctx.client.clientId}:${askId}`;
  return `daemon:${ctx.connectionId}:${askId}`;
}

const HUMAN_ONLY_ASK_SCOPES: ReadonlySet<string> = new Set(["always_ask_class", "outside_root", "policy_file"]);

const READ_PATH_TOOLS: ReadonlySet<string> = new Set(["read_file", "list_dir", "search_corpus"]);

const WRITE_PATH_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "move_path", "delete_path", "run_cmd"]);

export function isHumanOnlyAsk(pend: PendingAsk): boolean {
  if (pend.kind === "ask_node") return true;
  if (pend.kind === "amendment" && pend.tool !== undefined && READ_PATH_TOOLS.has(pend.tool)) return true;
  if (pend.kind === "amendment" && pend.tool !== undefined && pend.outsideRoot === true && WRITE_PATH_TOOLS.has(pend.tool)) return true;
  if (pend.kind !== "tool") return false;
  return pend.askScope !== undefined && HUMAN_ONLY_ASK_SCOPES.has(pend.askScope);
}
