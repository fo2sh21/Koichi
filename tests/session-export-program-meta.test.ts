import { describe, expect, test } from "bun:test";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { ingestTranscriptItems, loadTranscriptItem } from "../src/core/transcript.ts";
import { projectEvent } from "../src/daemon/project.ts";
import { EventItem } from "../src/protocol/events.ts";
import { data, setupServe } from "./mcp-serve-harness.ts";
import { scripted } from "./scripted-provider.ts";

const final = (text: string) => ({ finalAnswer: text, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });

async function waitUntil(what: string, check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function exportText(client: DaemonClient, sessionId: string, format: "markdown" | "jsonl"): Promise<string> {
  const iter = client.notifications()[Symbol.asyncIterator]();
  const chunks = new Map<number, string>();
  const collecting = (async () => {
    for (;;) {
      const n = await iter.next();
      if (n.done) return "";
      if (n.value.method === "export.chunk") chunks.set(n.value.params["index"] as number, n.value.params["chunk"] as string);
      if (n.value.method === "export.done") return [...chunks.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c).join("");
    }
  })();
  await client.request("sessions.export", { sessionId, format });
  return await collecting;
}

describe("exported and live program attribution", () => {
  test("jsonl export of a merged program and human prompt keeps programText", async () => {
    const h = await setupServe(() => scripted([final("human answer")]));
    let human: DaemonClient | null = null;
    try {
      const started = data(await h.value().call("start_run", { prompt: "/btw note from prog", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      human = await connectLocal({ stateDir: h.stateDir }, { name: "human-test", version: "0", kind: "human" });
      await human.request("prompt", { sessionId, text: "human prompt here" });
      await waitUntil("turn finish", () => h.daemon.sessions.get(sessionId)?.turn === null);
      const jsonl = await exportText(human, sessionId, "jsonl");
      const lines = jsonl
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const user = lines.find((line) => line["type"] === "user_message");
      expect(user).toBeDefined();
      expect(user!["program"]).toBe("prog");
      expect(user!["programText"]).toBe("<btw>\nnote from prog\n</btw>");
      expect(user!["programParts"]).toBeUndefined();
      expect(String(user!["text"])).toContain("human prompt here");
      for (const line of lines) expect(EventItem.safeParse(line).success).toBe(true);
    } finally {
      await human?.close().catch(() => undefined);
      await h.cleanup();
    }
  }, 15000);

  test("transcript projection keeps programText and programParts for two programs", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text: "first\n\nsecond\n\nhuman words" } }],
        [
          { text: "first", origin: "human", program: "prog" },
          { text: "second", origin: "human", program: "prog2" },
          { text: "human words", origin: "human" },
        ],
      );
      const event = appendEvent(db, "r1", "transcript.append", { items: stored.meta }, { actor: "kernel" });
      const item = projectEvent(event, { loadBlob: (ref) => loadTranscriptItem(db, ref) });
      expect(item).toMatchObject({
        type: "user_message",
        turnId: "r1",
        text: "first\n\nsecond\n\nhuman words",
        program: "prog",
        programText: "first",
        programParts: [
          { program: "prog", text: "first" },
          { program: "prog2", text: "second" },
        ],
      });
      expect(EventItem.safeParse(item).success).toBe(true);
    } finally {
      db.close();
    }
  });

  test("a malformed stored programParts is dropped but the message still projects", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const stored = ingestTranscriptItems(
        db,
        [{ source: "user", item: { kind: "user_text", text: "hello" } }],
        [
          { text: "hello", origin: "human", program: "prog" },
          { text: "mine", origin: "human" },
        ],
      );
      const meta = { ...stored.meta[0]!, programParts: [{ program: "prog" }] };
      const event = appendEvent(db, "r1", "transcript.append", { items: [meta] }, { actor: "kernel" });
      const item = projectEvent(event, { loadBlob: (ref) => loadTranscriptItem(db, ref) });
      expect(item).toMatchObject({ type: "user_message", program: "prog", programText: "hello" });
      expect(item).not.toHaveProperty("programParts");
    } finally {
      db.close();
    }
  });
});
