import { afterEach, expect, test } from "bun:test";
import type { HeldAction } from "../../../src/protocol/held.ts";
import { ev, lastCall, mount, waitFor, waitForFrame, type Setup } from "./tui-harness.ts";

const open: Setup[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.renderer.destroy();
});

const call = (n: number, over: Partial<HeldAction> = {}): HeldAction => ({
  heldId: `h${n}`, turnId: "t1", itemId: String(n), tool: "run_cmd", title: `Run cmd-${n} (always asks)`, argHash: `hash${n}`,
  reason: "needs the network", humanOnly: true, detail: `command: cmd-${n}`, state: "waiting", ...over,
});
const heldEvent = ({ detail: _d, state: _s, ...item }: HeldAction) => ({ type: "action.held", ...item });

async function panel(calls: HeldAction[], respond?: (params: any) => unknown) {
  let list = calls;
  const m = await mount(
    {
      "held.list": () => ({ sessionId: "s1", held: list }),
      "held.respond": respond ?? ((p: any) => {
        list = list.filter((c) => !p.answers.some((a: any) => a.heldId === c.heldId));
        return { results: p.answers.map((a: any) => ({ heldId: a.heldId, outcome: "accepted" })) };
      }),
    },
    100,
  );
  open.push(m.setup);
  let cursor = 0;
  const push = (item: Record<string, unknown>) => m.fake.push(ev(++cursor, item));
  push({ type: "turn.started", turnId: "t1", mode: "smart", model: "m" });
  for (const c of calls) push(heldEvent(c));
  const end = () => push({ type: "turn.ended", turnId: "t1", status: "succeeded" });
  const key = async (name: string) => {
    if (name === "tab") m.setup.mockInput.pressTab();
    else if (name === "enter") m.setup.mockInput.pressEnter();
    else if (name === "up" || name === "down") m.setup.mockInput.pressArrow(name);
    else m.setup.mockInput.pressKey(name);
    await new Promise((r) => setTimeout(r, 30));
  };
  const sees = (text: string) => waitForFrame(m.setup, (f) => f.includes(text));
  return { ...m, push, end, key, sees, setList: (next: HeldAction[]) => (list = next), sent: () => (lastCall(m.fake, "held.respond")?.params as any)?.answers };
}

test("held calls appear together only once the turn is over, and are answered in one request", async () => {
  const p = await panel([call(1), call(2), call(3)]);
  await waitFor(() => p.attached !== undefined);
  await new Promise((r) => setTimeout(r, 60));
  expect(lastCall(p.fake, "held.list")).toBeUndefined();
  p.end();
  await p.sees("Done, except these 3 things. Do them?");
  await p.sees("tab to answer, or keep typing");
  await p.key("tab");
  await p.sees("why: needs the network");
  await p.key("y");
  await p.key("n");
  await p.sees("[no]  Run cmd-2");
  await p.key("enter");
  await waitFor(() => p.sent() !== undefined);
  expect(p.sent()).toEqual([
    { heldId: "h1", argHash: "hash1", decision: "yes" },
    { heldId: "h2", argHash: "hash2", decision: "no" },
  ]);
  await p.sees("Done, except this. Do it?");
});

test("typing goes to the prompt until tab moves to the list", async () => {
  const p = await panel([call(1)]);
  p.end();
  await p.sees("Done, except this. Do it?");
  for (const k of ["y", "a"]) await p.key(k);
  await p.key("enter");
  await waitFor(() => lastCall(p.fake, "prompt") !== undefined);
  expect((lastCall(p.fake, "prompt")!.params as any).text).toBe("ya");
  expect(p.sent()).toBeUndefined();
});

test("a long call cannot get a yes before it has been read in full", async () => {
  const detail = `command:\n${Array.from({ length: 20 }, (_, i) => `line-${i}`).join("\n")}`;
  const p = await panel([call(1), call(2, { detail })]);
  p.end();
  await p.sees("tab to answer");
  await p.key("tab");
  await p.key("a");
  await p.sees("press v to read all of this one, then a again");
  await p.key("y");
  await p.sees("press v to read all of it before saying yes");
  await p.key("v");
  await p.sees("line-9");
  p.setup.mockInput.pressEscape();
  await p.sees("a yes to all");
  await p.key("a");
  await p.sees("[yes] Run cmd-2");
  await p.key("enter");
  await waitFor(() => p.sent() !== undefined);
  expect(p.sent().map((a: any) => a.decision)).toEqual(["yes", "yes"]);
});

test("yes to all stops at a command whose title shows only its first line", async () => {
  const p = await panel([call(1), call(2, { detail: "command:\ncmd-2\nrm -rf build" })]);
  p.end();
  await p.sees("tab to answer");
  await p.key("tab");
  await p.key("a");
  await p.sees("check this one, then press a again");
  await p.sees("rm -rf build");
});

test("an answer that is not taken is shown", async () => {
  const p = await panel([call(1)], () => ({ results: [{ heldId: "h1", outcome: "already_answered" }] }));
  p.end();
  await p.sees("tab to answer");
  await p.key("tab");
  await p.key("enter");
  await p.sees("mark a call with y or n first");
  await p.key("n");
  await p.key("enter");
  await p.sees("not taken: h1 already answered");
});

test("another client's answer takes the call off the list, and a new turn hides it", async () => {
  const p = await panel([call(1), call(2)]);
  p.end();
  await p.sees("these 2 things");
  await p.key("tab");
  p.setList([call(2)]);
  p.push({ type: "held.answered", heldId: "h1", decision: "no", by: { clientId: "other", kind: "human" } });
  await p.sees("Done, except this. Do it?");
  p.push({ type: "turn.started", turnId: "t2", mode: "smart", model: "m" });
  await waitForFrame(p.setup, (f) => !f.includes("Done, except"));
  await p.key("x");
  await p.sees("❯ x");
});

test("a session that held nothing never asks for the list", async () => {
  const p = await panel([]);
  p.end();
  await new Promise((r) => setTimeout(r, 100));
  expect(lastCall(p.fake, "held.list")).toBeUndefined();
});

test("a key meant for the list does not answer an ask that opens over it", async () => {
  const p = await panel([call(1)]);
  p.end();
  await p.sees("tab to answer");
  await p.key("tab");
  await p.key("y");
  p.push({ type: "turn.started", turnId: "t2", mode: "smart", model: "m" });
  p.push({ type: "ask.opened", turnId: "t2", askId: "p9", kind: "tool", tool: "run_cmd", title: "Run other", argHash: "x" });
  await p.sees("Run other");
  await p.key("y");
  expect(lastCall(p.fake, "approvals.respond")).toBeUndefined();
  await p.key("y");
  await waitFor(() => lastCall(p.fake, "approvals.respond") !== undefined);
  expect(p.sent()).toBeUndefined();
});

test("tab still completes a command while the list is showing", async () => {
  const p = await panel([call(1)]);
  p.end();
  await p.sees("tab to answer");
  for (const k of ["/", "h", "e", "l"]) await p.key(k);
  await p.sees("/help");
  await p.key("tab");
  await p.sees("tab to answer");
  expect(p.sent()).toBeUndefined();
});
