import { BoxRenderable, createCliRenderer } from "@opentui/core";
import type { CliRenderer } from "@opentui/core";
import type { DaemonClient } from "../../../src/client/types.ts";
import { createSession, prompt, respond } from "../../../src/client/helpers.ts";
import { TuiStore, type OpenAsk } from "./store.ts";
import { createSessionCleanup } from "./session-cleanup.ts";
import { OverlayHost } from "./overlays.ts";
import { resolveTheme, type Theme } from "./theme.ts";
import type { PickerSession } from "./views/picker.ts";
import { createTranscript } from "./views/transcript.ts";
import { createApprovals } from "./views/approvals.ts";
import { createBanner } from "./views/banner.ts";
import { createStatus } from "./views/status.ts";
import { createInput } from "./views/input.ts";

export interface RunTuiOptions {
  sessionId?: string;
  projectRoot?: string;
  title?: string;
  mode?: "plan" | "build" | "auto";
  model?: string;
  theme?: string;
  createRenderer?: () => Promise<CliRenderer>;
}

export interface TuiHandle {
  store: TuiStore;
  close(): Promise<void>;
  closed: Promise<void>;
}

export async function runTui(client: DaemonClient, opts: RunTuiOptions): Promise<TuiHandle> {
  const cleanup = createSessionCleanup(client, opts);
  let sessionId = opts.sessionId;
  if (sessionId === undefined) {
    const created = await createSession(client, {
      projectRoot: opts.projectRoot ?? process.cwd(),
      title: opts.title,
      mode: opts.mode ?? "build",
      model: opts.model,
    });
    sessionId = created.session.sessionId;
    cleanup.trackCreated(sessionId);
  }
  const sid: string = sessionId;
  const store = new TuiStore(sid);
  let renderer: CliRenderer;
  try {
    const info = await client.request<{ session: { mode: string; model?: string; title?: string } }>("sessions.get", { sessionId: sid });
    store.setSession({ mode: info.session.mode, model: info.session.model, title: info.session.title });
    await client.request("sessions.subscribe", { sessionId: sid });
    renderer = opts.createRenderer ? await opts.createRenderer() : await createCliRenderer({ exitOnCtrlC: false });
  } catch (err) {
    await cleanup.cleanup();
    throw err;
  }
  const attached = attachTui(client, sid, store, renderer, {
    theme: resolveTheme(opts.theme),
    onActivity: (activeId) => cleanup.markUsed(activeId),
    onClose: () => cleanup.cleanup(),
  });
  renderer.root.add(attached.root);
  let destroyed = false;
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    renderer.destroy();
  };
  const closed = attached.closed.then(destroy);
  const close = async (): Promise<void> => {
    await attached.close();
    destroy();
  };
  return { store, close, closed };
}

export interface AttachTuiOptions {
  theme?: Theme;
  onActivity?: (sessionId: string) => void;
  onClose?: () => Promise<void>;
}

export interface AttachedTui {
  root: BoxRenderable;
  focusInput(): void;
  close(): Promise<void>;
  closed: Promise<void>;
}

export function attachTui(client: DaemonClient, sessionId: string, store: TuiStore, renderer: CliRenderer, opts?: AttachTuiOptions): AttachedTui {
  let sid = sessionId;
  const ctx = renderer;
  const theme = opts?.theme ?? resolveTheme();
  const root = new BoxRenderable(ctx, { flexDirection: "column", width: "100%", height: "100%" });

  const banner = createBanner(ctx, theme);
  const transcript = createTranscript(ctx, theme);
  const status = createStatus(ctx, theme);
  const approvals = createApprovals(ctx, theme);
  let host!: OverlayHost;
  const paint = (extra?: string): void => {
    const snap = store.getSnapshot();
    banner.render(snap.mode);
    transcript.render(snap.rows, view);
    approvals.render(snap.asks, denyReason !== null);
    status.render(snap, extra ?? (denyReason !== null ? "deny reason mode" : undefined));
    host.renderAll();
  };

  let denyReason: { askId: string } | null = null;
  let lastCtrlC = 0;
  const view = { showReasoning: false, fullOutput: false };
  let finished = false;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });

  const report = (what: string, e: unknown): void => {
    store.pushError(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
    paint();
  };

  const answer = async (ask: OpenAsk, decision: "once" | "run" | "project" | "deny", reason?: string): Promise<void> => {
    if (ask.argHash === undefined) return;
    try {
      const res = await respond(client, {
        sessionId: sid,
        askId: ask.askId,
        argHash: ask.argHash,
        decision,
        ...(reason !== undefined && reason.length > 0 ? { reason } : {}),
      });
      if (res.accepted !== true) {
        store.pushError(`approval not accepted${res.outcome ? ` (${res.outcome})` : ""}`);
        paint();
      }
    } catch (e) {
      report("approval", e);
    }
  };

  const answerUser = async (ask: OpenAsk, text: string): Promise<void> => {
    try {
      const res = await client.request<{ accepted: boolean; outcome?: string }>("askUser.respond", {
        sessionId: sid,
        askId: ask.askId,
        answer: text,
      });
      if (res.accepted !== true) {
        store.pushError(`answer not accepted${res.outcome ? ` (${res.outcome})` : ""}`);
        paint();
      }
    } catch (e) {
      report("answer", e);
    }
  };

  const currentAsk = (): OpenAsk | undefined => store.getSnapshot().asks[0];
  const isUserAsk = (ask: OpenAsk): boolean => ask.kind === "ask_user" || ask.argHash === undefined;

  const input = createInput(renderer, (text: string) => {
    const trimmed = text.trim();
    const ask = currentAsk();
    if (denyReason !== null) {
      const target = denyReason;
      denyReason = null;
      input.clear();
      if (ask && ask.askId === target.askId) void answer(ask, "deny", trimmed);
      paint();
      return;
    }
    if (ask && isUserAsk(ask)) {
      if (trimmed.length === 0) return;
      input.clear();
      void answerUser(ask, trimmed);
      return;
    }
    if (trimmed.length === 0) return;
    submitPrompt(text);
  }, theme);
  const submitPrompt = (raw: string): void => {
    const expanded = host.prepareSubmit(raw);
    input.clear();
    paint();
    const text = expanded?.trim() ?? "";
    if (text.length === 0) return;
    opts?.onActivity?.(sid);
    const running = store.getSnapshot().turnState !== "idle";
    void (async () => {
      try {
        if (running) await client.request("turn.steer", { sessionId: sid, text });
        else await prompt(client, { sessionId: sid, text });
      } catch (e) {
        report(running ? "steer" : "prompt", e);
      }
    })();
  };
  host = new OverlayHost(renderer, client, input.node, () => input.focus(), {
    submit: submitPrompt,
    quit: () => {
      void finish();
    },
    switchSession: (session: PickerSession) => switchSession(session),
    currentSessionId: () => sid,
    projectRoot: async () => {
      const info = await client.request<{ session: { projectRoot: string } }>("sessions.get", { sessionId: sid });
      return info.session.projectRoot;
    },
    lastTurnId: () => {
      const rows = store.getSnapshot().rows;
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i]!;
        if ("turnId" in row && typeof row.turnId === "string") return row.turnId;
      }
      return undefined;
    },
    mode: () => {
      const ask = currentAsk();
      if (denyReason !== null || (ask !== undefined && isUserAsk(ask))) return "reply";
      return ask === undefined ? "prompt" : "blocked";
    },
    size: () => ({ width: renderer.width, height: renderer.height }),
    notify: () => paint(),
  }, theme);
  const switchSession = (session: PickerSession): void => {
    const next = session.sessionId;
    if (next === sid) {
      input.focus();
      return;
    }
    void (async () => {
      try {
        await client.request("sessions.unsubscribe", { sessionId: sid });
      } catch { /* best effort */ }
      sid = next;
      denyReason = null;
      askFocus = null;
      store.resetSession(next);
      host.resetForSession();
      input.clear();
      try {
        const info = await client.request<{ session: { mode: string; model?: string; title?: string } }>(
          "sessions.get",
          { sessionId: next },
        );
        store.setSession({ mode: info.session.mode, model: info.session.model, title: info.session.title });
      } catch (e) {
        report("switch", e);
      }
      try {
        await client.request("sessions.subscribe", { sessionId: next });
      } catch (e) {
        report("switch", e);
      }
      input.focus();
      paint();
    })();
  };
  root.add(banner.node);
  root.add(transcript.node);
  root.add(approvals.node);
  root.add(host.node);
  root.add(input.container);
  root.add(status.node);
  input.focus();
  input.node.onContentChange = () => host.onInputChanged();
  input.node.onCursorChange = () => host.onInputChanged();
  renderer.keyInput.on("paste", (event) => host.handlePaste(event));

  let askFocus: string | null = null;
  const syncFocus = (): void => {
    const ask = currentAsk();
    if (ask && !isUserAsk(ask) && denyReason === null) {
      if (askFocus !== ask.askId) {
        askFocus = ask.askId;
        input.node.blur();
      }
      return;
    }
    if (askFocus !== null) {
      askFocus = null;
      input.focus();
    }
  };

  store.subscribe(() => {
    const snap = store.getSnapshot();
    if (snap.rows.some((r) => r.kind === "user")) opts?.onActivity?.(sid);
    host.syncHistory(snap.rows);
    if (snap.asks.length > 0) host.closeOverlays();
    syncFocus();
    paint();
  });
  paint();

  renderer.keyInput.on("keypress", (key) => {
    const snap = store.getSnapshot();
    if (key.ctrl && key.name === "c") {
      key.preventDefault();
      if (input.node.plainText.length > 0) {
        input.clear();
        return;
      }
      const now = Date.now();
      if (now - lastCtrlC < 2000) {
        void finish();
        return;
      }
      lastCtrlC = now;
      paint("press ctrl+c again to exit");
      return;
    }
    if (key.ctrl && (key.name === "o" || key.name === "t")) {
      key.preventDefault();
      if (key.name === "o") view.fullOutput = !view.fullOutput;
      else view.showReasoning = !view.showReasoning;
      paint();
      return;
    }
    if (key.name !== "escape" && host.handleKey(key)) {
      paint();
      return;
    }
    if (key.name === "escape") {
      key.preventDefault();
      if (denyReason !== null) {
        const target = denyReason;
        denyReason = null;
        input.clear();
        const ask = currentAsk();
        if (ask && ask.askId === target.askId) void answer(ask, "deny");
        paint();
        return;
      }
      if (host.handleKey(key)) return;
      if (snap.turnState !== "idle") void client.request("turn.interrupt", { sessionId: sid }).catch((e) => report("interrupt", e));
      return;
    }
    const ask = snap.asks[0];
    if (key.name === "tab" && ask && !isUserAsk(ask) && denyReason === null) {
      key.preventDefault();
      if (input.node.focused) input.node.blur();
      else input.focus();
      return;
    }
    if (!ask || denyReason !== null) return;
    if (isUserAsk(ask)) {
      if (!key.ctrl && !key.meta && (!input.node.focused || input.node.plainText.length === 0)) {
        const n = Number(key.name);
        const choice = Number.isInteger(n) && n >= 1 && n <= 9 ? ask.choices?.[n - 1] : undefined;
        if (choice !== undefined) {
          key.preventDefault();
          void answerUser(ask, choice);
        }
      }
      return;
    }
    if (input.node.focused) return;
    if (key.name === "1" || key.name === "y") {
      key.preventDefault();
      void answer(ask, "once");
    } else if (key.name === "2") {
      key.preventDefault();
      void answer(ask, "run");
    } else if (key.name === "3") {
      key.preventDefault();
      void answer(ask, "project");
    } else if (key.name === "n" || key.name === "d") {
      key.preventDefault();
      denyReason = { askId: ask.askId };
      input.clear();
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

  let finishPromise: Promise<void> | null = null;
  const finish = (): Promise<void> => {
    if (finishPromise) return finishPromise;
    finished = true;
    finishPromise = (async () => {
      try { await client.request("sessions.unsubscribe", { sessionId: sid }); } catch {}
      if (opts?.onClose) { try { await opts.onClose(); } catch {} }
      resolveClosed();
    })();
    return finishPromise;
  };

  return { root, focusInput: () => input.focus(), close: finish, closed };
}
