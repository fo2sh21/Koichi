import { expect, test } from "bun:test";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { answererId, buildProvenance, isHumanOnlyAsk } from "../src/daemon/sessions/provenance.ts";
import type { PendingAsk } from "../src/daemon/sessions/store.ts";
import { ApprovalsRespondParams, AskUserRespondParams } from "../src/protocol/turns.ts";

function ctx(kind: "human" | "agent" | null): ConnectionContext {
  const client = kind === null ? null : { clientId: "c1", name: "n", kind, scopes: ["read"], projects: [] };
  return { connectionId: "k1", channel: "pipe", client } as unknown as ConnectionContext;
}

const ask = (over: Partial<PendingAsk>): PendingAsk => ({ askId: "a", argHash: "h", proposalEventId: 1, kind: "tool", ...over });

test("human client answers are human; exec-policy and agents are not", () => {
  expect(buildProvenance(ctx("human"), { via: "telegram:1" })).toEqual({ clientId: "c1", kind: "human", channel: "pipe", human: true, via: "telegram:1" });
  expect(buildProvenance(ctx("human"), { autoApprovedBy: "exec-policy" })).toMatchObject({ human: false, autoApprovedBy: "exec-policy" });
  expect(buildProvenance(ctx("agent"), {})).toMatchObject({ kind: "agent", human: false });
});

test("auth off answers carry null identity and count as the owner's", () => {
  expect(buildProvenance(ctx(null), {})).toEqual({ clientId: null, kind: null, channel: "pipe", human: true });
  expect(answererId(ctx(null), "a")).toBe("daemon:k1:a");
  expect(answererId(ctx("agent"), "a")).toBe("client:c1:a");
});

test("only always-ask and outside-root tool asks are human-only", () => {
  expect(isHumanOnlyAsk(ask({ askScope: "always_ask_class" }))).toBe(true);
  expect(isHumanOnlyAsk(ask({ askScope: "outside_root" }))).toBe(true);
  expect(isHumanOnlyAsk(ask({}))).toBe(false);
  expect(isHumanOnlyAsk(ask({ kind: "amendment", askScope: "amendment" }))).toBe(false);
  expect(isHumanOnlyAsk(ask({ kind: "ask_user" }))).toBe(false);
});

test("via is validated on both respond methods", () => {
  const base = { sessionId: "s", askId: "a", argHash: "h", decision: "once" };
  expect(ApprovalsRespondParams.safeParse({ ...base, via: "telegram:12345" }).success).toBe(true);
  expect(ApprovalsRespondParams.safeParse({ ...base, via: "x".repeat(129) }).success).toBe(false);
  expect(ApprovalsRespondParams.safeParse({ ...base, via: "bad label" }).success).toBe(false);
  expect(ApprovalsRespondParams.safeParse({ ...base, autoApprovedBy: "someone" }).success).toBe(false);
  expect(AskUserRespondParams.safeParse({ sessionId: "s", askId: "a", answer: "x", via: "a/b" }).success).toBe(false);
});
