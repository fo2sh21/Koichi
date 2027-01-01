import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { data, setupServe } from "./mcp-serve-harness.ts";
import { scripted } from "./scripted-provider.ts";

const final = (text: string) => ({ finalAnswer: text, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });
const write = (path: string, content: string) => ({
  proposals: [{ tool: "write_file", args: { path, content } }],
  stopReason: "continue" as const,
  tokensIn: 1,
  tokensOut: 1,
});

async function waitUntil(what: string, check: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function checkpoint(h: Awaited<ReturnType<typeof setupServe>>, sessionId: string, label: string): Promise<string> {
  const list = await h.value().connection.request<{ checkpoints: { checkpointId: string; label?: string }[] }>("rewind.list", { sessionId });
  const hit = list.checkpoints.find((c) => c.label === label);
  if (!hit) throw new Error(`no checkpoint ${label}; have ${list.checkpoints.map((c) => c.label).join(", ")}`);
  return hit.checkpointId;
}

async function humanPrompt(human: DaemonClient, h: Awaited<ReturnType<typeof setupServe>>, sessionId: string, text: string): Promise<void> {
  await human.request("prompt", { sessionId, text });
  await waitUntil("turn to finish", () => h.daemon.sessions.get(sessionId)?.turn === null);
}

describe("mcp-serve follows rewind", () => {
  test("rewind to the start of turn 2 of 3 hides the cut turns, then a new turn shows normally", async () => {
    const provider = scripted([
      write("a.txt", "one"),
      final("first answer"),
      write("b.txt", "two"),
      final("second answer"),
      write("c.txt", "three"),
      final("third answer"),
      write("d.txt", "four"),
      final("new answer"),
    ]);
    const h = await setupServe(() => provider);
    let human: DaemonClient | null = null;
    try {
      const started = data(await h.value().call("start_run", { prompt: "first prompt", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      expect(started).toMatchObject({ state: "finished", answer: "first answer" });
      data(await h.value().call("send_message", { sessionId, text: "second prompt" }));
      const third = data(await h.value().call("send_message", { sessionId, text: "third prompt" }));
      expect(third).toMatchObject({ state: "finished", answer: "third answer" });
      const turn2 = await checkpoint(h, sessionId, "turn 2 start");
      const early = data(await h.value().call("read_session", { sessionId, limit: 1 }));
      expect(early.messages).toHaveLength(1);
      expect(early.nextCursor).toBe(1);

      human = await connectLocal({ stateDir: h.stateDir }, { name: "human-test", version: "0", kind: "human" });
      await human.request("prompt", { sessionId, text: `/rewind ${turn2}` });

      const read = data(await h.value().call("read_session", { sessionId }));
      expect(read.messages).toEqual([
        { role: "user", text: "first prompt", turnId: expect.stringContaining("-t1") },
        { role: "assistant", text: "first answer", turnId: expect.stringContaining("-t1") },
      ]);
      const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked).toMatchObject({ state: "finished", answer: "first answer" });
      expect(checked.changedFiles).toEqual([{ path: "a.txt", added: 1, removed: 0 }]);
      expect(JSON.stringify(checked)).not.toContain("b.txt");
      expect(JSON.stringify(checked)).not.toContain("c.txt");
      expect(checked.questions).toBeUndefined();

      const page = data(await h.value().call("read_session", { sessionId, cursor: early.nextCursor }));
      expect(page.messages).toEqual([{ role: "assistant", text: "first answer", turnId: expect.stringContaining("-t1") }]);
      const past = data(await h.value().call("read_session", { sessionId, cursor: 2 }));
      expect(past.messages).toEqual([]);
      expect(past.nextCursor).toBeUndefined();

      const next = data(await h.value().call("send_message", { sessionId, text: "new prompt" }));
      expect(next).toMatchObject({ state: "finished", answer: "new answer" });
      const after = data(await h.value().call("read_session", { sessionId }));
      expect(after.messages.map((m: { text: string }) => m.text)).toEqual(["first prompt", "first answer", "new prompt", "new answer"]);
      expect(after.messages.at(-1).turnId).toContain("-t4");
    } finally {
      await human?.close().catch(() => undefined);
      await h.cleanup();
    }
  });

  test("rewind to the start of turn 1 leaves the session idle with no turn fields", async () => {
    const h = await setupServe(() =>
      scripted([write("a.txt", "one"), final("first answer")]),
    );
    let human: DaemonClient | null = null;
    try {
      const started = data(await h.value().call("start_run", { prompt: "first prompt", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      const turn1 = await checkpoint(h, sessionId, "turn 1 start");
      human = await connectLocal({ stateDir: h.stateDir }, { name: "human-test", version: "0", kind: "human" });
      await human.request("rewind.apply", { sessionId, checkpointId: turn1, mode: "conversation" });

      const read = data(await h.value().call("read_session", { sessionId }));
      expect(read.messages).toEqual([]);
      const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked).toEqual({ sessionId, state: "idle", costUsd: expect.any(Number) });
    } finally {
      await human?.close().catch(() => undefined);
      await h.cleanup();
    }
  });

  test("a files-only restore cuts nothing", async () => {
    const h = await setupServe(() => scripted([write("a.txt", "one"), final("first answer")]));
    let human: DaemonClient | null = null;
    try {
      const started = data(await h.value().call("start_run", { prompt: "first prompt", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      const turn1 = await checkpoint(h, sessionId, "turn 1 start");
      human = await connectLocal({ stateDir: h.stateDir }, { name: "human-test", version: "0", kind: "human" });
      await human.request("rewind.apply", { sessionId, checkpointId: turn1, mode: "files" });

      const read = data(await h.value().call("read_session", { sessionId }));
      expect(read.messages).toEqual([
        { role: "user", text: "first prompt", turnId: expect.stringContaining("-t1") },
        { role: "assistant", text: "first answer", turnId: expect.stringContaining("-t1") },
      ]);
      const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked).toMatchObject({ state: "finished", answer: "first answer" });
    } finally {
      await human?.close().catch(() => undefined);
      await h.cleanup();
    }
  });

  test("a rewind before the program opens the session is honored when it subscribes", async () => {
    const provider = scripted([write("a.txt", "one"), final("first answer"), write("b.txt", "two"), final("second answer")]);
    const h = await setupServe(() => provider);
    let human: DaemonClient | null = null;
    try {
      const project = join(h.base, "fresh");
      mkdirSync(project);
      human = await connectLocal({ stateDir: h.stateDir }, { name: "human-test", version: "0", kind: "human" });
      const created = await human.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: project, mode: "build" });
      const sessionId = created.session.sessionId;
      await humanPrompt(human, h, sessionId, "first prompt");
      await humanPrompt(human, h, sessionId, "second prompt");
      const turn2 = await checkpoint(h, sessionId, "turn 2 start");
      await human.request("rewind.apply", { sessionId, checkpointId: turn2, mode: "both" });

      const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked).toMatchObject({ state: "finished", answer: "first answer" });
      expect(JSON.stringify(checked)).not.toContain("b.txt");
      const read = data(await h.value().call("read_session", { sessionId }));
      expect(read.messages.map((m: { text: string }) => m.text)).toEqual(["first prompt", "first answer"]);
    } finally {
      await human?.close().catch(() => undefined);
      await h.cleanup();
    }
  });

  test("a rewind of a rewind cuts the remaining turns too", async () => {
    const h = await setupServe(() =>
      scripted([
        final("first answer"),
        final("second answer"),
        final("third answer"),
      ]),
    );
    let human: DaemonClient | null = null;
    try {
      const started = data(await h.value().call("start_run", { prompt: "first prompt", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      data(await h.value().call("send_message", { sessionId, text: "second prompt" }));
      data(await h.value().call("send_message", { sessionId, text: "third prompt" }));
      const turn1 = await checkpoint(h, sessionId, "turn 1 start");
      const turn2 = await checkpoint(h, sessionId, "turn 2 start");
      human = await connectLocal({ stateDir: h.stateDir }, { name: "human-test", version: "0", kind: "human" });
      await human.request("prompt", { sessionId, text: `/rewind ${turn2} conversation` });
      let read = data(await h.value().call("read_session", { sessionId }));
      expect(read.messages.map((m: { text: string }) => m.text)).toEqual(["first prompt", "first answer"]);
      await human.request("prompt", { sessionId, text: `/rewind ${turn1} conversation` });
      read = data(await h.value().call("read_session", { sessionId }));
      expect(read.messages).toEqual([]);
      const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked).toEqual({ sessionId, state: "idle", costUsd: expect.any(Number) });
    } finally {
      await human?.close().catch(() => undefined);
      await h.cleanup();
    }
  });
});
