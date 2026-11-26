import { expect, test } from "bun:test";
import { fuzzyRank, fuzzyScore } from "../src/fuzzy.ts";
import { PromptHistory } from "../src/editor/history.ts";
import { PasteStore, cleanPastedBytes, countLines } from "../src/editor/pastes.ts";
import { AtCompleter, parseAtPrefix } from "../src/editor/atcomplete.ts";
import { LOCAL_COMMANDS, SlashPalette, toPaletteCommands } from "../src/palette.ts";
import { buildUnifiedDiff } from "../src/diff.ts";
import { HistorySearch } from "../src/historysearch.ts";
import { SessionPicker } from "../src/views/picker.ts";
import type { DaemonClient } from "../../../src/client/types.ts";

test("fuzzy prefers prefixes and word starts", () => {
  expect(fuzzyScore("bu", "build") ?? -1).toBeGreaterThan(fuzzyScore("bu", "rebuild") ?? -1);
  expect(fuzzyScore("xyz", "build")).toBe(null);
  const ranked = fuzzyRank("se", [{ name: "sessions" }, { name: "base" }, { name: "zzz" }]);
  expect(ranked.map((r) => (r as { name: string }).name)).toEqual(["sessions", "base"]);
});

test("history recalls newest first and restores the draft", () => {
  const history = new PromptHistory();
  history.seed(["first", "second"]);
  history.push("third");
  expect(history.recallUp("draft")).toBe("third");
  expect(history.recallUp("draft")).toBe("second");
  expect(history.recallDown()).toBe("third");
  expect(history.recallDown()).toBe("draft");
  expect(history.isBrowsing()).toBe(false);
  history.seed(["zero"]);
  expect(history.size).toBe(4);
  expect(history.search("ir")).toEqual(["third", "first"]);
});

test("pastes collapse big bodies and expand markers", () => {
  const pastes = new PasteStore();
  const small = "a\nb";
  expect(pastes.collapse(small)).toEqual({ insert: small, marker: null });
  const big = Array.from({ length: 25 }, (_, i) => `line ${i}`).join("\n");
  const collapsed = pastes.collapse(big);
  expect(collapsed.marker).toBe("[pasted 25 lines #1]");
  expect(pastes.expand(`before\n${collapsed.marker!}\nafter`)).toBe(`before\n${big}\nafter`);
  expect(pastes.expand("before\n[pasted 3 lines #9]\nafter")).toBe("before\n[pasted 3 lines #9]\nafter");
  pastes.prune("no markers here");
  expect(pastes.size).toBe(0);
  expect(countLines(big)).toBe(25);
  expect(cleanPastedBytes(new TextEncoder().encode("\x1b[31mred\x1b[0m\nok"))).toBe("red\nok");
});

test("at parsing finds the token before the cursor", () => {
  expect(parseAtPrefix("fix @src/ma")).toEqual({ prefix: "src/ma", suffix: "", start: 4 });
  expect(parseAtPrefix("plain text")).toBe(null);
  expect(parseAtPrefix("@")).toEqual({ prefix: "", suffix: "", start: 0 });
});

test("at completer loads, caps, and closes", async () => {
  const completer = new AtCompleter(async (prefix) => [`${prefix}-one`, `${prefix}-two`]);
  completer.type("src");
  await completer.flush("src");
  expect(completer.open).toBe(true);
  expect(completer.completions).toEqual(["src-one", "src-two"]);
  completer.move(1);
  expect(completer.current()).toBe("src-two");
  completer.move(1);
  expect(completer.current()).toBe("src-one");
  completer.type(null);
  expect(completer.open).toBe(false);
});

test("palette merges daemon and local commands", () => {
  const daemon = toPaletteCommands([{ name: "build", description: "Run build", args: { kind: "x" } }]);
  expect(daemon).toEqual([{ name: "/build", description: "Run build", takesArgs: true, local: false }]);
  const palette = new SlashPalette();
  palette.daemon = daemon;
  palette.loaded = true;
  palette.setQuery("bu");
  expect(palette.current()?.name).toBe("/build");
  palette.setQuery("zzz-no-match");
  expect(palette.current()).toBe(null);
  palette.setQuery("");
  expect(palette.filtered().length).toBe(daemon.length + LOCAL_COMMANDS.length);
});

test("palette records load failure and retries", async () => {
  const palette = new SlashPalette();
  await palette.ensureLoaded(async () => {
    throw new Error("down");
  });
  expect(palette.loadFailed).toBe(true);
  await palette.retry(async () => toPaletteCommands([{ name: "x", description: "y" }]));
  expect(palette.loaded).toBe(true);
  expect(palette.daemon).toHaveLength(1);
});

test("diff builder emits unified hunks", () => {
  expect(buildUnifiedDiff([])).toBe("");
  const text = buildUnifiedDiff([{
    path: "a.ts",
    status: "modified",
    hunks: [{ header: "@@ -1 +1 @@", lines: [{ op: "-", text: "old" }, { op: "+", text: "new" }, { op: " ", text: "same" }] }],
  }]);
  expect(text).toBe("--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n same");
});

test("history search edits, moves, and recalls", () => {
  const search = new HistorySearch();
  search.begin();
  expect(search.open).toBe(true);
  expect(search.key({ name: "x", sequence: "x" }, ["ax", "bx"])).toEqual({ type: "update" });
  expect(search.query).toBe("x");
  expect(search.key({ name: "down", sequence: "" }, ["ax", "bx"])).toEqual({ type: "update" });
  expect(search.highlighted).toBe(1);
  expect(search.key({ name: "return", sequence: "" }, ["ax", "bx"])).toEqual({ type: "recall", text: "bx" });
  search.begin();
  expect(search.key({ name: "escape", sequence: "" }, [])).toEqual({ type: "close" });
});

function stubClient(handlers: Record<string, (params: unknown) => unknown>): DaemonClient {
  return {
    hello: {},
    auth: null,
    request: (async <T>(method: string, params: unknown): Promise<T> => {
      const handler = handlers[method];
      if (!handler) throw new Error(`unexpected ${method}`);
      return handler(params) as T;
    }) as DaemonClient["request"],
    notifications: (() => {}) as DaemonClient["notifications"],
    closed: new Promise<void>(() => {}),
    close: async (): Promise<void> => {},
  };
}

test("picker loads, filters, renames, and archives", async () => {
  const renamed: unknown[] = [];
  const archived: unknown[] = [];
  const client = stubClient({
    "sessions.list": () => ({
      sessions: [
        { sessionId: "s2", projectRoot: "/repo", title: "second" },
        { sessionId: "s1", projectRoot: "/repo", title: "first" },
        { sessionId: "s9", projectRoot: "/other", title: "other" },
      ],
    }),
    "sessions.rename": (params) => {
      renamed.push(params);
      return {};
    },
    "sessions.archive": (params) => {
      archived.push(params);
      return {};
    },
  });
  const picker = new SessionPicker(client);
  await picker.show("/repo");
  expect(picker.visible().map((s) => s.sessionId)).toEqual(["s2", "s1"]);
  await picker.handleKey({ name: "s", sequence: "s" });
  await picker.handleKey({ name: "e", sequence: "e" });
  expect(picker.visible().map((s) => s.sessionId)).toEqual(["s2"]);
  await picker.handleKey({ name: "r", sequence: "r" });
  expect(picker.renaming).toBe(false);
  expect(picker.filter).toBe("ser");
  await picker.handleKey({ name: "backspace" });
  await picker.handleKey({ name: "backspace" });
  await picker.handleKey({ name: "backspace" });
  await picker.handleKey({ name: "r", sequence: "r" });
  expect(picker.renaming).toBe(true);
  await picker.handleKey({ name: "x", sequence: "X" });
  expect(await picker.handleKey({ name: "return" })).toEqual({ type: "changed" });
  expect(renamed).toEqual([{ sessionId: "s2", title: "secondX" }]);
  await picker.handleKey({ name: "down" });
  await picker.handleKey({ name: "a", sequence: "a" });
  expect(await picker.handleKey({ name: "y", sequence: "y" })).toEqual({ type: "changed" });
  expect(archived).toEqual([{ sessionId: "s1" }]);
  await picker.handleKey({ name: "tab" });
  expect(picker.visible().map((s) => s.sessionId)).toEqual(["s2", "s9"]);
  expect(await picker.handleKey({ name: "escape" })).toEqual({ type: "close" });
});

test("picker matches project roots case-insensitively on windows", async () => {
  const client = stubClient({ "sessions.list": () => ({ sessions: [{ sessionId: "s1", projectRoot: "D:/Repo/", title: "a" }] }) });
  const picker = new SessionPicker(client);
  await picker.show("d:\\repo");
  expect(picker.visible().length).toBe(process.platform === "win32" ? 1 : 0);
});

test("picker surfaces load failure", async () => {
  const client = stubClient({
    "sessions.list": () => {
      throw new Error("down");
    },
  });
  const picker = new SessionPicker(client);
  await picker.show("/repo");
  expect(picker.loadError).toBe("down");
  expect(picker.visible()).toEqual([]);
});

test("fuzzy ranks tighter subsequences first", () => {
  expect(fuzzyRank("rw", [{ name: "review" }, { name: "rewind" }]).map((c) => c.name)).toEqual(["rewind", "review"]);
  expect(fuzzyRank("co", [{ name: "compact" }, { name: "cost" }, { name: "recap" }]).map((c) => c.name)).toEqual(["compact", "cost"]);
});
