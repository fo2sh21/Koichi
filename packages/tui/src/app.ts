import { BoxRenderable, createCliRenderer } from "@opentui/core";
import type { CliRenderer } from "@opentui/core";
import type { DaemonClient } from "../../../src/client/types.ts";
import { createSession, prompt, respond } from "../../../src/client/helpers.ts";
import { TuiStore } from "./store.ts";
import { createTranscript } from "./views/transcript.ts";
import { createApprovals } from "./views/approvals.ts";
import { createStatus } from "./views/status.ts";
import { createInput } from "./views/input.ts";

export interface RunTuiOptions {
  sessionId?: string;
  projectRoot?: string;
  title?: string;
  mode?: "plan" | "build" | "auto";
  model?: string;
}

export interface TuiHandle {
  store: TuiStore;
  close(): Promise<void>;
  closed: Promise<void>;
}

export async function runTui(client: DaemonClient, opts: RunTuiOptions): Promise<TuiHandle> {
  let sessionId = opts.sessionId;
  if (sessionId === undefined) {
    const created = await createSession(client, {
      projectRoot: opts.projectRoot ?? process.cwd(),
      title: opts.title,
      mode: opts.mode ?? "build",
      model: opts.model,
    });
    sessionId = created.session.sessionId;
  } else {
    const got = await client.request<{ session: { sessionId: string; mode: string; model?: string } }>(
      "sessions.get",
      { sessionId },
    );
    void got;
  }
  const sid: string = sessionId;
  const store = new TuiStore(sid);
  const info = await client.request<{ session: { mode: string; model?: string; title?: string } }>(
    "sessions.get",
    { sessionId: sid },
  );
  store.setSession({
    mode: info.session.mode,
    model: info.session.model,
    title: info.session.title,
  });
  await client.request("sessions.subscribe", { sessionId: sid });

  const renderer = await createCliRenderer({ exitOnCtrlC: false });
  const attached = attachTui(client, sid, store, renderer);
  renderer.root.add(attached.root);
  const close = async (): Promise<void> => {
    await attached.close();
    renderer.destroy();
  };
  return { store, close, closed: attached.closed };
}

export interface AttachedTui {
  root: BoxRenderable;
  focusInput(): void;
  close(): Promise<void>;
  closed: Promise<void>;
}

export function attachTui(client: DaemonClient, sessionId: string, store: TuiStore, renderer: CliRenderer): AttachedTui {
  const sid = sessionId;
  const ctx = renderer;
  const root = new BoxRenderable(ctx, { flexDirection: "column", width: "100%", height: "100%" });

  const transcript = createTranscript(ctx);
  const status = createStatus(ctx);
  const approvals = createApprovals(ctx);
  const paint = (extra?: string): void => {
    const snap = store.getSnapshot();
    transcript.render(snap.rows);
    approvals.render(snap.asks, denyReason !== null);
    status.render(snap, extra ?? (denyReason !== null ? "deny reason mode" : undefined));
  };

  let denyReason: { askId: string; argHash: string } | null = null;
  let lastCtrlC = 0;
  let finished = false;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });

  const answer = async (askId: string, argHash: string, decision: "once" | "run" | "project" | "deny", reason?: string): Promise<void> => {
    try {
      await respond(client, { sessionId: sid, askId, argHash, decision, reason });
    } catch (e) {
      store.pushError(`approval failed: ${e instanceof Error ? e.message : String(e)}`);
      paint();
    }
  };

  const input = createInput(renderer, (text: string) => {
    const trimmed = text.trim();
    if (denyReason !== null) {
      if (trimmed.length > 0) void answer(denyReason.askId, denyReason.argHash, "deny", trimmed);
      denyReason = null;
      input.clear();
      paint();
      return;
    }
    if (trimmed.length === 0) return;
    input.clear();
    void (async () => {
      try {
        await prompt(client, { sessionId: sid, text: trimmed });
      } catch (e) {
        store.pushError(`prompt failed: ${e instanceof Error ? e.message : String(e)}`);
        paint();
      }
    })();
  });
  root.add(transcript.node);
  root.add(status.node);
  root.add(approvals.node);
  root.add(input.node);
  input.focus();

  store.subscribe(() => paint());
  paint();

  renderer.keyInput.on("keypress", (key) => {
    if (key.ctrl && key.name === "c") {
      key.preventDefault();
      const snap = store.getSnapshot();
      if (snap.turnState === "running" || snap.turnState === "waiting") {
        void client.request("turn.interrupt", { sessionId: sid }).catch(() => {});
        return;
      }
      const now = Date.now();
      if (now - lastCtrlC < 1500) {
        void finish();
        return;
      }
      lastCtrlC = now;
      paint("press ctrl+c again to exit");
      return;
    }
    if (denyReason !== null && key.name === "escape") {
      key.preventDefault();
      denyReason = null;
      paint();
      return;
    }
    const snap = store.getSnapshot();
    const ask = snap.asks[0];
    if (!ask || input.node.focused) {
      if (key.name === "escape" && input.node.focused) input.node.blur();
      return;
    }
    if (ask.argHash === undefined) return;
    if (key.name === "escape") {
      key.preventDefault();
      void answer(ask.askId, ask.argHash, "deny");
    } else if (key.name === "1") {
      key.preventDefault();
      void answer(ask.askId, ask.argHash, "once");
    } else if (key.name === "2") {
      key.preventDefault();
      void answer(ask.askId, ask.argHash, "run");
    } else if (key.name === "3") {
      key.preventDefault();
      void answer(ask.askId, ask.argHash, "project");
    } else if (key.name === "d") {
      key.preventDefault();
      void answer(ask.askId, ask.argHash, "deny");
    } else if (key.name === "r") {
      key.preventDefault();
      denyReason = { askId: ask.askId, argHash: ask.argHash };
      input.focus();
      paint();
    }
  });

  const pump = (async (): Promise<void> => {
    try {
      for await (const n of client.notifications()) {
        if (finished) return;
        if (n.method !== "event" && n.method !== "delta") continue;
        try {
          store.applyNotification(n.method, n.params);
        } catch (e) {
          store.pushError(`bad notification: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } catch (e) {
      if (!finished) {
        store.pushError(`connection lost: ${e instanceof Error ? e.message : String(e)}`);
        paint();
      }
    }
  })();
  void pump;

  const finish = async (): Promise<void> => {
    if (finished) return;
    finished = true;
    try {
      await client.request("sessions.unsubscribe", { sessionId: sid });
    } catch { /* best effort */ }
    resolveClosed();
  };

  return { root, focusInput: () => input.focus(), close: finish, closed };
}
