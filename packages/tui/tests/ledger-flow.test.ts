import { expect, test } from "bun:test";
import type { DaemonClient } from "../../../src/client/types.ts";
import type { ActionHost } from "../src/actions.ts";
import { entryActions, LedgerFlow, ledgerItems, type LedgerRow } from "../src/ledger-flow.ts";
import { ListPicker } from "../src/listpicker.ts";

const ROWS: LedgerRow[] = [
  { id: "c1", kind: "rule", text: "never push to main", source: "user_message", seq: 9, turn: 2 },
  { id: "c2", kind: "decision", text: "tokens last 15 minutes", source: "note_decision", seq: 14, turn: 3, confirmed: true },
  { id: "c3", kind: "rule", text: "run the tests", source: "instruction_file", seq: 1, path: "AGENTS.md" },
];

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

test("rows show text, kind group, source, turn and the confirmed mark", () => {
  const items = ledgerItems(ROWS);
  expect(items[0]).toMatchObject({ value: "c1", group: "rules", label: 'c1 "never push to main"', detail: "from your message · turn 2" });
  expect(items[1]).toMatchObject({ group: "decisions", label: 'c2 ✓ "tokens last 15 minutes"' });
  expect(items[1]!.detail).toBe("noted by the agent from your words · turn 3 · confirmed");
  expect(items[2]!.detail).toBe("from AGENTS.md · #1");
});

test("a confirmed entry can't be confirmed again and a file rule can't be removed here", () => {
  expect(entryActions(ROWS[1]!).find((a) => a.value === "confirm")?.disabled).toBe(true);
  const file = entryActions(ROWS[2]!).find((a) => a.value === "remove")!;
  expect(file.disabled).toBe(true);
  expect(file.detail).toContain("edit AGENTS.md");
});

test("picking an entry then confirm or remove calls the daemon and shows the refreshed list", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let rows = ROWS;
  const client = fakeClient((method, params) => {
    calls.push({ method, params });
    if (method === "ledger.list") return { sessionId: "s-1", entries: rows };
    if (method === "ledger.confirm") return { sessionId: "s-1", id: params["id"], confirmed: true };
    if (method === "ledger.remove") {
      rows = rows.filter((r) => r.id !== params["id"]);
      return { sessionId: "s-1", id: params["id"] };
    }
    throw new Error(method);
  });
  const notes: string[] = [];
  const h = host(client, notes);
  await new LedgerFlow(h).open();
  expect(h.list.spec!.title).toBe("pinned rules and decisions");
  h.list.spec!.onPick("c1");
  expect(h.list.spec!.items.map((i) => i.value)).toEqual(["confirm", "remove", "back"]);
  h.list.spec!.onPick("confirm");
  await tick();
  await tick();
  expect(calls.find((c) => c.method === "ledger.confirm")!.params).toEqual({ sessionId: "s-1", id: "c1" });
  expect(notes).toContain("confirmed c1");
  h.list.spec!.onPick("c1");
  h.list.spec!.onPick("remove");
  await tick();
  await tick();
  expect(calls.find((c) => c.method === "ledger.remove")!.params).toEqual({ sessionId: "s-1", id: "c1" });
  expect(h.list.spec!.items.map((i) => i.value)).toEqual(["c2", "c3"]);
});

test("an empty ledger and a draft session say so instead of listing", async () => {
  const notes: string[] = [];
  const h = host(fakeClient(() => ({ sessionId: "s-1", entries: [] })), notes);
  await new LedgerFlow(h).open();
  expect(h.list.error).toBe("no pinned rules or decisions");
  const draft = host(fakeClient(() => { throw new Error("no call"); }), notes, true);
  await new LedgerFlow(draft).open();
  expect(notes.at(-1)).toBe("rules needs a session: send a message first");
});
