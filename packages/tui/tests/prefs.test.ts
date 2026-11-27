import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Actions } from "../src/actions.ts";
import { ListPicker } from "../src/listpicker.ts";
import { loadPrefs, prefsPath, savePrefs, type TuiPrefs } from "../src/prefs.ts";
import { TuiStore } from "../src/store.ts";
import type { DaemonClient } from "../../../src/client/types.ts";

let prevConfig: string | undefined;
let dir: string;

beforeEach(() => {
  prevConfig = process.env.KOICHI_USER_CONFIG;
  dir = mkdtempSync(join(tmpdir(), "tui-prefs-"));
  process.env.KOICHI_USER_CONFIG = join(dir, "config.json");
});

afterEach(() => {
  if (prevConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevConfig;
});

function fakeClient(handler: (method: string, params: unknown) => unknown): DaemonClient {
  return {
    hello: {},
    auth: null,
    async request<T>(method: string, params: unknown): Promise<T> {
      return (await handler(method, params)) as T;
    },
    notifications: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
    closed: new Promise<void>(() => {}),
    async close(): Promise<void> {},
  } as DaemonClient;
}

function makeActions(store: TuiStore, client: DaemonClient, remembered: Partial<TuiPrefs>[]): Actions {
  return new Actions({
    client,
    store,
    list: new ListPicker(),
    sid: () => "s1",
    isDraft: () => false,
    goDraft: async () => "/repo",
    openList: () => {},
    switchTo: async () => {},
    created: () => {},
    note: () => {},
    fail: (what, e) => {
      throw new Error(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    },
    paint: () => {},
    remember: (p) => {
      remembered.push(p);
    },
  });
}

test("missing file loads as empty", () => {
  expect(loadPrefs()).toEqual({});
});

test("prefs live next to the user config", () => {
  expect(prefsPath()).toBe(join(dir, "tui.json"));
});

test("saved model then effort round-trip", () => {
  savePrefs({ model: "acme/large" });
  savePrefs({ effort: "high" });
  expect(loadPrefs()).toEqual({ model: "acme/large", effort: "high" });
});

test("corrupt json loads as empty", () => {
  writeFileSync(prefsPath(), "{oops", "utf8");
  expect(loadPrefs()).toEqual({});
});

test("only valid fields survive a load", () => {
  writeFileSync(prefsPath(), JSON.stringify({ model: "acme/large", effort: "turbo", apiKey: "x", extra: { a: 1 } }), "utf8");
  expect(loadPrefs()).toEqual({ model: "acme/large" });
  writeFileSync(prefsPath(), JSON.stringify({ model: "noslash", effort: "low" }), "utf8");
  expect(loadPrefs()).toEqual({ effort: "low" });
  writeFileSync(prefsPath(), JSON.stringify(["acme/large"]), "utf8");
  expect(loadPrefs()).toEqual({});
});

test("save creates folders that do not exist yet", () => {
  const nested = join(dir, "a", "b", "tui.json");
  savePrefs({ model: "acme/large" }, nested);
  expect(loadPrefs(nested)).toEqual({ model: "acme/large" });
});

test("saved file holds only model and effort", () => {
  savePrefs({ model: "acme/large", effort: "low", apiKey: "x" } as Partial<TuiPrefs>);
  expect(Object.keys(JSON.parse(readFileSync(prefsPath(), "utf8"))).sort()).toEqual(["effort", "model"]);
});

test("setModel remembers the daemon model and effort", async () => {
  const store = new TuiStore("s1");
  const client = fakeClient((method) => {
    if (method === "sessions.setModel") return { model: "acme/large", effort: "high" };
    throw new Error(`unexpected ${method}`);
  });
  const remembered: Partial<TuiPrefs>[] = [];
  await makeActions(store, client, remembered).setModel("acme/large");
  expect(remembered).toEqual([{ model: "acme/large", effort: "high" }]);
});

test("setModel without a daemon effort remembers the model only", async () => {
  const store = new TuiStore("s1");
  const client = fakeClient((method) => {
    if (method === "sessions.setModel") return { model: "acme/large" };
    throw new Error(`unexpected ${method}`);
  });
  const remembered: Partial<TuiPrefs>[] = [];
  await makeActions(store, client, remembered).setModel("acme/large");
  expect(remembered).toEqual([{ model: "acme/large" }]);
});

test("setEffort remembers the effort", async () => {
  const store = new TuiStore("s1");
  store.setSession({ model: "acme/large" });
  const client = fakeClient((method) => {
    if (method === "sessions.setModel") return { model: "acme/large", effort: "low" };
    throw new Error(`unexpected ${method}`);
  });
  const remembered: Partial<TuiPrefs>[] = [];
  await makeActions(store, client, remembered).setEffort("low");
  expect(remembered).toEqual([{ effort: "low" }]);
});

test("setEffort falls back to the requested level", async () => {
  const store = new TuiStore("s1");
  store.setSession({ model: "acme/large" });
  const client = fakeClient((method) => {
    if (method === "sessions.setModel") return { model: "acme/large" };
    throw new Error(`unexpected ${method}`);
  });
  const remembered: Partial<TuiPrefs>[] = [];
  await makeActions(store, client, remembered).setEffort("medium");
  expect(remembered).toEqual([{ effort: "medium" }]);
});
