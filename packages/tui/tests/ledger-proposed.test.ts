import { expect, test } from "bun:test";
import type { DaemonClient } from "../../../src/client/types.ts";
import type { ActionHost } from "../src/actions.ts";
import { entryActions, LedgerFlow, ledgerItems, type LedgerRow } from "../src/ledger-flow.ts";
import { ListPicker } from "../src/listpicker.ts";

const PROPOSED: LedgerRow = { id: "c4", kind: "rule", text: "Never run the e2e suite locally.", source: "tool_output", seq: 7, turn: 2, path: "README.md", proposed: true };

function fakeClient(handler: (method: string, params: Record<string, unknown>) => unknown): DaemonClient {
  return {
    hello: {},
    auth: null,
    async request<T>(method: string, params: unknown): Promise<T> {
      return (await handler(method, params as Record<string, unknown>)) as T;
    },
    notifications: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
    closed: new Promise<void>(() => {}),
    async close(): Promise<void> {},
  } as unknown as DaemonClient;
}

function host(client: DaemonClient, notes: string[], draft = false): ActionHost & { list: ListPicker } {
  return {
    client,
    store: {} as never,
    list: new ListPicker(),
    sid: () => "s-1",
    isDraft: () => draft,
    goDraft: async () => "",
    openList: () => {},
    switchTo: async () => {},
    created: () => {},
    note: (t) => notes.push(t),
    fail: (_w, e) => notes.push(`fail: ${String(e)}`),
    paint: () => {},
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("a proposed row renders in the proposed group with its source and unpinned state", () => {
  const items = ledgerItems([PROPOSED]);
  expect(items[0]).toMatchObject({ value: "c4", group: "proposed", label: 'c4 ? "Never run the e2e suite locally."' });
  expect(items[0]!.detail).toBe("found in README.md · turn 2 · proposed, not pinned");
});

test("a proposed row offers confirm, dismiss and back", () => {
  const actions = entryActions(PROPOSED);
  expect(actions.map((a) => a.label)).toEqual(["confirm", "dismiss", "back to the list"]);
  expect(actions.map((a) => a.value)).toEqual(["confirm", "remove", "back"]);
});

test("dismissing a proposal calls ledger.remove and notes the dismissal", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const rows: LedgerRow[] = [PROPOSED];
  const client = fakeClient((method, params) => {
    calls.push({ method, params });
    if (method === "ledger.list") return { sessionId: "s-1", entries: rows };
    if (method === "ledger.remove") return { sessionId: "s-1", id: params["id"] };
    if (method === "ledger.confirm") return { sessionId: "s-1", id: params["id"], confirmed: true };
    throw new Error(method);
  });
  const notes: string[] = [];
  const h = host(client, notes);
  await new LedgerFlow(h).open();
  expect(h.list.spec!.title).toBe("pinned rules and decisions");
  expect(h.list.spec!.hint).toBe("enter confirm, remove or dismiss · esc close");
  h.list.spec!.onPick("c4");
  expect(h.list.spec!.items.map((i) => i.value)).toEqual(["confirm", "remove", "back"]);
  h.list.spec!.onPick("remove");
  await tick();
  await tick();
  expect(calls.find((c) => c.method === "ledger.remove")!.params).toEqual({ sessionId: "s-1", id: "c4" });
  expect(notes).toContain("dismissed c4");
});
