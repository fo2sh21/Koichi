import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { scripted } from "./scripted-provider.ts";
import { data, errorText, setupServe } from "./mcp-serve-harness.ts";

const final = (text: string) => ({ finalAnswer: text, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });

describe("mcp-serve tools", () => {
  test("lists only the few session and settings tools", async () => {
    const h = await setupServe(() => scripted([final("unused")]));
    try {
      const listed = await h.value().client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "answer",
        "answer_held",
        "check_run",
        "list_sessions",
        "read_session",
        "send_message",
        "settings",
        "start_run",
        "stop_run",
      ]);
      for (const tool of listed.tools) {
        expect(tool.description?.length ?? 0).toBeGreaterThan(5);
        expect(tool.inputSchema).toBeDefined();
        expect(tool.outputSchema).toBeDefined();
      }
    } finally {
      await h.cleanup();
    }
  });

  test("runs to finish, reports the changed file, and pages the conversation", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [{ tool: "write_file", args: { path: "new.txt", content: "hello-new" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : final("All done"),
    );
    const h = await setupServe(() => provider);
    try {
      const started = data(
        await h.value().call("start_run", { prompt: "write the file", projectRoot: h.root }),
      );
      expect(started.state).toBe("finished");
      expect(started.answer).toBe("All done");
      expect(started.checks).toBe("passed");
      expect(started.changedFiles).toEqual([{ path: "new.txt", added: 1, removed: 0 }]);
      expect(typeof started.costUsd).toBe("number");
      const sessionId = started.sessionId as string;

      const checked = data(await h.value().call("check_run", { sessionId }));
      expect(checked.state).toBe("finished");
      expect(checked.answer).toBe("All done");

      const first = data(await h.value().call("read_session", { sessionId, limit: 1 }));
      expect(first.messages).toHaveLength(1);
      expect(first.nextCursor).toBe(1);
      const second = data(await h.value().call("read_session", { sessionId, cursor: first.nextCursor }));
      expect(second.messages.length).toBeGreaterThan(0);
      expect(second.messages.some((m: any) => m.role === "assistant" && m.text === "All done")).toBe(true);

      const listed = data(await h.value().call("list_sessions", { projectRoot: h.root }));
      expect((listed.sessions as any[]).some((s) => s.sessionId === sessionId)).toBe(true);
      const other = data(await h.value().call("list_sessions", { projectRoot: join(h.base, "elsewhere") }));
      expect(other.sessions).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });

  test("unknown session and bad arguments come back as tool errors with text", async () => {
    const h = await setupServe(() => scripted([final("unused")]));
    try {
      const unknown = await errorText(h.value().call("check_run", { sessionId: "nope" }));
      expect(unknown).toContain("unknown session");
      const noProject = await errorText(h.value().call("start_run", { prompt: "hi", projectRoot: join(h.base, "missing") }));
      expect(noProject).toContain("projectRoot");
    } finally {
      await h.cleanup();
    }
  });
});
