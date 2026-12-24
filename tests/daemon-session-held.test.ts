import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { respondHeld } from "../src/daemon/sessions/held.ts";
import { heldSession, stamp } from "./daemon-held-fixture.ts";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});
async function session(...args: Parameters<typeof heldSession>) {
  const s = await heldSession(...args);
  open.push(s);
  return s;
}

test("a held call does not stop the turn, and every client sees it and can answer it once", async () => {
  const s = await session([[stamp("a.txt")], [{ name: "list_dir", args: { path: "." } }]]);
  const items = await s.turn("go");
  expect(items.at(-1)).toMatchObject({ status: "succeeded" });
  expect(items.some((i) => i["type"] === "ask.opened")).toBe(false);
  const live = items.find((i) => i["type"] === "action.held")!;
  const [listed] = await s.held();
  expect(listed).toMatchObject({ heldId: live["heldId"], argHash: live["argHash"], tool: "run_cmd", state: "waiting", humanOnly: true });
  expect(listed!["title"]).toContain("a.txt");

  const phone = await s.connect();
  expect(await s.held(phone)).toHaveLength(1);
  expect(await s.answer(listed!, "no", { reason: "not that one", via: "phone" }, phone)).toBe("accepted");
  const seen = await s.until((i) => i["type"] === "held.answered");
  expect(seen.at(-1)).toMatchObject({ heldId: listed!["heldId"], decision: "no", reason: "not that one", by: { kind: "human" } });
  expect(await s.answer(listed!, "yes")).toBe("already_answered");
  expect(await s.held()).toEqual([]);
  expect(existsSync(join(s.root, "a.txt"))).toBe(false);
  phone.close();
});

test("the same call held again replaces the earlier one", async () => {
  const s = await session([[stamp("a.txt")], [], [stamp("a.txt")], []]);
  await s.turn("go");
  const [first] = await s.held();
  await s.turn("again");
  const list = await s.held();
  expect(list).toHaveLength(1);
  expect(list[0]!["heldId"]).not.toBe(first!["heldId"]);
  expect(await s.answer(first!, "yes")).toBe("stale");
  expect(await s.answer({ ...list[0]!, argHash: "other" }, "yes")).toBe("stale");
  expect(s.events("held.answered")).toEqual([]);
});

test("only a person can say yes to a command that always asks, and a no is open to any approver", async () => {
  const s = await session([[stamp("a.txt")], []]);
  await s.turn("go");
  const [held] = await s.held();
  expect(held).toMatchObject({ humanOnly: true });
  expect(await s.answer(held!, "yes", { autoApprovedBy: "exec-policy" })).toBe("needs_human");
  const agent = { connectionId: "c9", channel: "pipe", client: { clientId: "bot", name: "bot", kind: "agent", scopes: ["approve"], projects: [] } } as unknown as ConnectionContext;
  const params = { sessionId: s.sessionId, answers: [{ heldId: held!["heldId"], argHash: held!["argHash"], decision: "yes" as const }] };
  const deps = { db: s.db, sessions: s.daemon.sessions } as unknown as Parameters<typeof respondHeld>[0];
  expect(respondHeld(deps, params, agent).results[0]!.outcome).toBe("needs_human");
  expect(respondHeld(deps, { ...params, answers: [{ ...params.answers[0]!, decision: "no" }] }, agent).results[0]!.outcome).toBe("accepted");
  expect(s.events("held.answered")).toMatchObject([{ decision: "no", provenance: { clientId: "bot", kind: "agent", human: false } }]);
});

test("a client that keeps sending wrong answers is cut off", async () => {
  const s = await session([[stamp("a.txt")], []]);
  await s.turn("go");
  const [held] = await s.held();
  const wrong = { ...held!, argHash: "nope" };
  for (let i = 0; i < 30; i++) expect(await s.answer(wrong, "yes")).toBe("stale");
  const error = await s.answer(wrong, "yes").catch((e: Error) => e.message);
  expect(error).toContain("too many rejected answers");
});

test("a call held in a turn that was rewound is gone from the list", async () => {
  const s = await session([[stamp("a.txt")], []]);
  await s.turn("go");
  const [held] = await s.held();
  const point = (await s.ask("rewind.list", { sessionId: s.sessionId })).checkpoints[0];
  await s.ask("rewind.apply", { sessionId: s.sessionId, checkpointId: point.id ?? point.checkpointId, mode: "conversation" });
  expect(await s.held()).toEqual([]);
  expect(await s.answer(held!, "yes")).toBe("stale");
});

test("build mode still stops and asks", async () => {
  const s = await session([[stamp("a.txt")], []], { mode: "build" });
  await s.ask("prompt", { sessionId: s.sessionId, text: "go" });
  const items = await s.until((i) => i["type"] === "ask.opened");
  expect(items.some((i) => i["type"] === "action.held")).toBe(false);
  expect(await s.held()).toEqual([]);
});
