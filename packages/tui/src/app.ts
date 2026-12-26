import { BoxRenderable, createCliRenderer } from "@opentui/core";
import type { CliRenderer } from "@opentui/core";
import type { DaemonClient } from "../../../src/client/types.ts";
import { prompt } from "../../../src/client/helpers.ts";
import { TuiStore } from "./store.ts";
import type { TuiPrefs } from "./prefs.ts";
import { createDraftController, draftNoteFor, isDraftSid, NEW_SESSION_TITLE } from "./draft.ts";
import type { DraftController } from "./draft.ts";
import { createSessionCleanup } from "./session-cleanup.ts";
import { OverlayHost } from "./overlays.ts";
import { AskController } from "./asks.ts";
import { Actions } from "./actions.ts";
import { handleTranscriptScroll } from "./scroll-keys.ts";
import { resolveTheme, type Theme } from "./theme.ts";
import type { PickerSession } from "./views/picker.ts";
import { createTranscript } from "./views/transcript.ts";
import { createApprovals } from "./views/approvals.ts";
import { createBanner } from "./views/banner.ts";
import { createWelcome, renderMainPane } from "./views/welcome.ts";
import { createStatus } from "./views/status.ts";
import { createInput } from "./views/input.ts";
import { HeldController } from "./held.ts";
import { createHeldPanel } from "./views/held.ts";
import { skillNotices, type SkillNoticeEntry } from "./skill-notices.ts";

export interface RunTuiOptions {
  sessionId?: string;
  projectRoot?: string;
  title?: string;
  mode?: "plan" | "build" | "smart" | "auto";
  model?: string;
  theme?: string;
  loadPrefs?: () => TuiPrefs;
  remember?: (p: Partial<TuiPrefs>) => void;
  createRenderer?: () => Promise<CliRenderer>;
}

export interface TuiHandle {
  store: TuiStore;
  close(): Promise<void>;
  closed: Promise<void>;
}

export async function runTui(client: DaemonClient, opts: RunTuiOptions): Promise<TuiHandle> {
  const cleanup = createSessionCleanup(client, opts);
  const prefs: TuiPrefs = opts.sessionId === undefined ? (opts.loadPrefs ?? (() => ({})))() : {};
  const store = new TuiStore(opts.sessionId ?? "");
  let renderer: CliRenderer;
  try {
    if (opts.sessionId !== undefined) {
      const info = await client.request<{ session: { mode: string; model?: string; title?: string; effort?: string; projectRoot?: string; costUsd?: number } }>("sessions.get", { sessionId: opts.sessionId });
      const s = info.session;
      store.setSession({ mode: s.mode, model: s.model, title: s.title, effort: s.effort, projectRoot: s.projectRoot, costUsd: s.costUsd });
      await client.request("sessions.subscribe", { sessionId: opts.sessionId });
    } else {
      store.setSession({
        projectRoot: opts.projectRoot ?? process.cwd(),
        mode: opts.mode ?? "build",
        ...(opts.model ?? prefs.model ? { model: opts.model ?? prefs.model } : {}),
        ...(prefs.effort ? { effort: prefs.effort } : {}),
      });
    }
    renderer = opts.createRenderer ? await opts.createRenderer() : await createCliRenderer({ exitOnCtrlC: false });
  } catch (err) {
    await cleanup.cleanup();
    throw err;
  }
  const attached = attachTui(client, opts.sessionId ?? null, store, renderer, {
    theme: resolveTheme(opts.theme),
    draftTitle: opts.title,
    remember: opts.remember,
    onActivity: (activeId) => cleanup.markUsed(activeId),
    onCreated: (newId) => cleanup.trackNew(newId),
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
  draftTitle?: string;
  remember?: (p: Partial<TuiPrefs>) => void;
  onActivity?: (sessionId: string) => void;
  onCreated?: (sessionId: string) => void;
  onClose?: () => Promise<void>;
}

export interface AttachedTui {
  root: BoxRenderable;
  focusInput(): void;
  close(): Promise<void>;
  closed: Promise<void>;
}

const PAINT_GAP_MS = 16;

export function attachTui(client: DaemonClient, sessionId: string | null, store: TuiStore, renderer: CliRenderer, opts?: AttachTuiOptions): AttachedTui {
  let sid: string | null = sessionId;
  const ctx = renderer;
  const theme = opts?.theme ?? resolveTheme();
  const root = new BoxRenderable(ctx, { flexDirection: "column", width: "100%", height: "100%" });

  const banner = createBanner(ctx, theme);
  const transcript = createTranscript(ctx, theme);
  const welcome = createWelcome(ctx, theme);
  const status = createStatus(ctx, theme);
  const approvals = createApprovals(ctx, theme);
  const heldPanel = createHeldPanel(ctx, theme);
  let host!: OverlayHost;
  let asks!: AskController;
  let held!: HeldController;
  let statusExtra: { text: string; until: number } | null = null;
  let lastPaint = 0;
  let paintTimer: ReturnType<typeof setTimeout> | null = null;
  const paint = (extra?: string): void => {
    if (finished) return;
    if (paintTimer) {
      clearTimeout(paintTimer);
      paintTimer = null;
    }
    lastPaint = Date.now();
    if (extra !== undefined) statusExtra = { text: extra, until: lastPaint + 4000 };
    if (statusExtra && statusExtra.until < lastPaint) statusExtra = null;
    const snap = store.getSnapshot();
    banner.render(snap.mode);
    approvals.node.visible = !host.askFullOpen;
    renderMainPane(transcript, welcome, isDraftSid(sid), snap, view, renderer.width, welcomeCount);
    approvals.render(snap.asks, asks.viewState());
    heldPanel.node.visible = !host.askFullOpen;
    heldPanel.render(held.viewState());
    status.render(isDraftSid(sid) && snap.title === undefined ? { ...snap, title: NEW_SESSION_TITLE } : snap, renderer.width, asks.denyMode() ? "deny: type a reason" : statusExtra?.text);
    host.renderAll();
  };
  const schedulePaint = (): void => {
    if (paintTimer) return;
    const wait = PAINT_GAP_MS - (Date.now() - lastPaint);
    if (wait <= 0) paint();
    else paintTimer = setTimeout(() => { paintTimer = null; paint(); }, wait);
  };

  let welcomeCount: number | null = null;
  let lastCtrlC = 0;
  const view = { showReasoning: false, fullOutput: false };
  let finished = false;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });

  const report = (what: string, e: unknown): void => {
    store.pushError(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
    paint();
  };

  let noticeSid: string | null | undefined;
  const refreshSkillNotices = (): void => {
    noticeSid = sid;
    if (sid === null) {
      store.setSkillNotices([]);
      return;
    }
    const wanted = sid;
    const root = store.getSnapshot().projectRoot ?? process.cwd();
    void client
      .request<{ skills?: unknown }>("skills.list", { projectRoot: root, sessionId: wanted })
      .then((res) => {
        if (finished || sid !== wanted) return;
        const entries = Array.isArray(res?.skills) ? (res.skills as SkillNoticeEntry[]) : [];
        const notices = skillNotices(entries);
        store.setSkillNotices(notices.top, notices.changed);
      })
      .catch(() => {});
  };

  const input = createInput(renderer, (text: string) => {
    if (asks.submit(text)) {
      paint();
      return;
    }
    if (text.trim().length === 0) return;
    submitPrompt(text);
  }, theme);
  asks = new AskController({ client, store, input, sid: () => sid ?? "", paint: () => paint(), showFull: (ask) => host.openAskFull(ask) });
  held = new HeldController({ client, store, input, sid: () => sid, paint: () => paint(), width: () => renderer.width, showFull: (ask) => host.openAskFull(ask), onKey: () => asks.noteKey() });

  const submitPrompt = (raw: string): void => {
    const expanded = host.prepareSubmit(raw);
    if (expanded === null) {
      input.clear();
      paint();
      return;
    }
    if (isDraftSid(sid)) {
      draft.submitDraft(expanded);
      return;
    }
    input.clear();
    const text = expanded.trim();
    if (text.length === 0) {
      paint();
      return;
    }
    opts?.onActivity?.(sid);
    const running = store.getSnapshot().turnState !== "idle";
    if (!running && !text.startsWith("/")) store.addPending(text);
    paint();
    const target = sid;
    void (async () => {
      try {
        if (running) await client.request("turn.steer", { sessionId: target, text });
        else await prompt(client, { sessionId: target, text });
      } catch (e) {
        if (!running && target === sid) store.clearPending();
        report(running ? "steer" : "prompt", e);
      }
    })();
  };

  let draft!: DraftController;

  const setComposer = (text: string): void => {
    input.node.setText(text);
    host.onInputChanged();
  };
  const actions = new Actions({
    client,
    store,
    get list() { return host.list; },
    sid: () => sid,
    isDraft: () => sid === null,
    goDraft: (root) => draft.goDraft(root),
    openList: () => host.openList(),
    switchTo: (next) => draft.switchTo(next),
    created: (id) => opts?.onCreated?.(id),
    note: (text) => paint(text),
    fail: (what, e) => report(what, e),
    paint: () => paint(),
    remember: opts?.remember,
    setComposer,
  });

  draft = createDraftController({
    client,
    store,
    title: opts?.draftTitle,
    getSid: () => sid,
    setSid: (next) => { sid = next; },
    resetForSession: () => {
      asks.reset();
      held.reset();
      host.resetForSession();
      input.clear();
    },
    focusComposer: () => input.focus(),
    setComposer,
    clearComposer: () => input.clear(),
    refresh: () => actions.refresh(),
    report,
    note: (text) => paint(text),
    paint: () => paint(),
    trackNew: (id) => opts?.onCreated?.(id),
    markUsed: (id) => opts?.onActivity?.(id),
    openModelPicker: (title) => actions.pickModel(title),
    welcomeCount: (count) => { welcomeCount = count; },
  });

  host = new OverlayHost(renderer, client, input.node, () => input.focus(), {
    submit: submitPrompt,
    quit: () => {
      void finish();
    },
    draftCommand: (name) => {
      if (sid !== null) return false;
      input.clear();
      paint(draftNoteFor(name));
      return true;
    },
    switchSession: (session: PickerSession) => void draft.switchTo(session.sessionId).catch((e) => report("switch", e)),
    command: (name, arg) => void actions.run(name, arg),
    currentSessionId: () => sid,
    projectRoot: async () => store.getSnapshot().projectRoot ?? (await actions.refresh())?.projectRoot ?? process.cwd(),
    lastTurnId: () => {
      const rows = store.getSnapshot().rows;
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i]!;
        if ("turnId" in row && typeof row.turnId === "string") return row.turnId;
      }
      return undefined;
    },
    mode: () => (held.focused ? "blocked" : asks.mode()),
    size: () => ({ width: renderer.width, height: renderer.height }),
    notify: () => paint(),
  }, theme);

  root.add(banner.node);
  root.add(transcript.node);
  root.add(welcome.node);
  root.add(approvals.node);
  root.add(heldPanel.node);
  root.add(host.node);
  root.add(input.container);
  root.add(status.node);
  input.focus();
  input.node.onContentChange = () => host.onInputChanged();
  input.node.onCursorChange = () => host.onInputChanged();
  renderer.keyInput.on("paste", (event) => host.handlePaste(event));

  let deltaBurst = false;
  let turnWasRunning = false;
  store.subscribe(() => {
    if (finished) return;
    const snap = store.getSnapshot();
    if (noticeSid !== sid) refreshSkillNotices();
    if (snap.rows.some((r) => r.kind === "user")) opts?.onActivity?.(sid ?? "");
    host.syncHistory(snap.rows);
    if (snap.asks.length > 0) host.closeOverlays();
    held.sync();
    asks.syncFocus();
    const running = snap.turnState === "running" || snap.turnState === "waiting";
    if (turnWasRunning && !running) void actions.refresh().then(() => { refreshSkillNotices(); schedulePaint(); });
    turnWasRunning = running;
    if (deltaBurst) schedulePaint();
    else paint();
  });
  paint();
  refreshSkillNotices();

  if (isDraftSid(sid)) draft.start();

  const idleChord = (key: { ctrl?: boolean; shift?: boolean; name: string }): (() => Promise<void>) | null => {
    if (asks.mode() !== "prompt" || host.hasOverlay()) return null;
    if (key.ctrl && key.name === "n") return () => actions.newSession();
    if (key.ctrl && key.name === "p") return () => actions.pickModel();
    if (key.shift && key.name === "tab") return () => actions.toggleMode();
    return null;
  };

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
    const chord = idleChord(key);
    if (chord) {
      key.preventDefault();
      void chord().catch((e) => report("command", e)).finally(() => paint());
      return;
    }
    if (!host.hasOverlay() && held.key(key)) {
      paint();
      return;
    }
    if (key.name !== "escape" && host.handleKey(key)) {
      paint();
      return;
    }
    if (key.name === "escape") {
      key.preventDefault();
      if (asks.escape()) {
        paint();
        return;
      }
      if (host.handleKey(key)) {
        paint();
        return;
      }
      if (snap.turnState !== "idle") {
        if (isDraftSid(sid)) paint(draftNoteFor("interrupt"));
        else void client.request("turn.interrupt", { sessionId: sid }).catch((e) => report("interrupt", e));
      }
      return;
    }
    if (handleTranscriptScroll(key, transcript, Math.max(1, renderer.height - 6))) {
      paint();
      return;
    }
    if (asks.key(key)) paint();
  });

  const pump = (async (): Promise<void> => {
    try {
      for await (const n of client.notifications()) {
        if (finished) return;
        if (n.method !== "event" && n.method !== "delta") continue;
        try {
          deltaBurst = n.method === "delta";
          store.applyNotification(n.method, n.params);
          deltaBurst = false;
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
    if (paintTimer) clearTimeout(paintTimer);
    finishPromise = (async () => {
      if (sid !== null) {
        try { await client.request("sessions.unsubscribe", { sessionId: sid }); } catch {}
      }
      if (opts?.onClose) { try { await opts.onClose(); } catch {} }
      resolveClosed();
    })();
    return finishPromise;
  };

  return { root, focusInput: () => input.focus(), close: finish, closed };
}
