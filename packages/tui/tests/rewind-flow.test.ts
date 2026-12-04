import { expect, test } from "bun:test";
import type { DaemonClient } from "../../../src/client/types.ts";
import { ListPicker } from "../src/listpicker.ts";
import { previewText, RewindFlow, timelineItems, type FlowHost, type Timeline } from "../src/rewind-flow.ts";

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

const TIMELINE: Timeline = {
  checkpoints: [
    { checkpointId: "5", label: "turn 2 start", trigger: "PRE_TURN", branchId: 0, card: "Changed a.txt. Files: a.txt.", verifier: { ok: true, label: "PASS" } },
    { checkpointId: "3", label: "write_file b.txt", trigger: "PRE_EXEC", branchId: 1, flags: [{ kind: "network_call", tool: "web_fetch" }] },
  ],
  branches: [
    { branchId: 0, active: true, costUsd: 0.1, tokensIn: 10, tokensOut: 5 },
    { branchId: 1, active: false, costUsd: 0.25, tokensIn: 100, tokensOut: 20, prompt: "try the other way", verdict: { ok: false, label: "FAIL" } },
  ],
  restores: [{ checkpointId: "2", mode: "both", fileCount: 3, undoCheckpointId: "7" }],
};

test("timeline rows show trigger, verifier badge, flags, card and abandoned-branch cost; restores are undoable", () => {
  const items = timelineItems(TIMELINE, "rewind");
  expect(items[0]).toMatchObject({ value: "5", group: "current branch", detail: "Changed a.txt. Files: a.txt." });
  expect(items[0]!.label).toContain("✓");
  expect(items[1]!.label).toContain("⚠1");
  expect(items[1]!.group).toContain("abandoned #1 · $0.2500 · 120 tok · failed FAIL");
  expect(items[2]).toMatchObject({ value: "undo:7", group: "restores" });
  expect(timelineItems(TIMELINE, "fork").some((i) => i.group === "restores")).toBe(false);
});

test("preview text marks restore, recreate and delete", () => {
  expect(previewText([], false)).toBe("no file changes");
  expect(previewText([{ path: "a", change: "restore" }, { path: "b", change: "recreate" }, { path: "c", change: "delete" }], false)).toBe(
    "3 file(s): ~a +b -c",
  );
});

function host(client: DaemonClient, out: { notes: string[]; composer: string[]; switched: string[] }): FlowHost & { list: ListPicker } {
  return {
    client,
    store: {} as never,
    list: new ListPicker(),
    sid: () => "s-1",
    isDraft: () => false,
    goDraft: async () => "",
    openList: () => {},
    switchTo: async (id) => {
      out.switched.push(id);
    },
    created: () => {},
    note: (t) => out.notes.push(t),
    fail: (_w, e) => out.notes.push(`fail: ${String(e)}`),
    paint: () => {},
    setComposer: (t) => out.composer.push(t),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("rewind picks a checkpoint, then a mode, and puts the abandoned prompt back in the input", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = fakeClient((method, params) => {
    calls.push({ method, params });
    if (method === "rewind.list") return TIMELINE;
    if (method === "checkpoints.diff") return { files: [{ path: "a.txt", change: "restore" }], truncated: false };
    if (method === "rewind.apply") return { prompt: "second try" };
    throw new Error(method);
  });
  const out = { notes: [] as string[], composer: [] as string[], switched: [] as string[] };
  const h = host(client, out);
  await new RewindFlow(h).pick("rewind");
  h.list.spec!.onPick("5");
  await tick();
  await tick();
  expect(h.list.spec!.title).toContain("1 file(s): ~a.txt");
  expect(h.list.spec!.items.map((i) => i.value)).toEqual(["both", "conversation", "files"]);
  h.list.spec!.onPick("conversation");
  await tick();
  await tick();
  expect(calls.find((c) => c.method === "rewind.apply")!.params).toMatchObject({ checkpointId: "5", mode: "conversation" });
  expect(out.composer).toEqual(["second try"]);
});

test("an external-edit refusal offers restoring everything except the user's files", async () => {
  const applied: Record<string, unknown>[] = [];
  const client = fakeClient((method, params) => {
    if (method === "rewind.list") return TIMELINE;
    if (method === "checkpoints.diff") return { files: [], truncated: false };
    if (method === "rewind.apply") {
      applied.push(params);
      if (params["keepExternal"] !== true) throw new Error("Rewind blocked: b.txt changed outside the agent");
      return {};
    }
    throw new Error(method);
  });
  const out = { notes: [] as string[], composer: [] as string[], switched: [] as string[] };
  const h = host(client, out);
  await new RewindFlow(h).pick("rewind");
  h.list.spec!.onPick("5");
  await tick();
  await tick();
  h.list.spec!.onPick("both");
  await tick();
  await tick();
  expect(h.list.spec!.title).toBe("files changed outside the agent");
  h.list.spec!.onPick("keep");
  await tick();
  await tick();
  expect(applied.at(-1)).toMatchObject({ keepExternal: true, mode: "both" });
});

test("fork switches to the new session and offers no files-only mode", async () => {
  const client = fakeClient((method) => {
    if (method === "rewind.list") return TIMELINE;
    if (method === "checkpoints.diff") return { files: [], truncated: false };
    if (method === "sessions.fork") return { session: { sessionId: "s-2" }, carriedTokens: 42 };
    throw new Error(method);
  });
  const out = { notes: [] as string[], composer: [] as string[], switched: [] as string[] };
  const h = host(client, out);
  await new RewindFlow(h).pick("fork");
  h.list.spec!.onPick("5");
  await tick();
  await tick();
  expect(h.list.spec!.items.map((i) => i.value)).toEqual(["both", "conversation"]);
  h.list.spec!.onPick("both");
  await tick();
  await tick();
  expect(out.switched).toEqual(["s-2"]);
  expect(out.notes.at(-1)).toContain("carries ~42 tokens");
});
