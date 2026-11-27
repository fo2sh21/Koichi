import type { DaemonClient } from "../../../src/client/types.ts";
import { createSession, prompt } from "../../../src/client/helpers.ts";
import type { TuiStore } from "./store.ts";
import { samePath } from "./views/picker.ts";

export const NEW_SESSION_TITLE = "new session";

export const WELCOME_MODEL_TITLE = "Welcome: pick a provider and model (saved for next time)";

export function isDraftSid(sid: string | null): sid is null {
  return sid === null;
}

export function draftNoteFor(command: string): string {
  const name = command.replace(/^\//, "").trim().split(/\s+/)[0] ?? "";
  switch (name) {
    case "rename":
      return "nothing to rename yet: send a message first";
    case "diff":
      return "nothing to diff yet: send a message first";
    case "archive":
      return "nothing to archive yet: send a message first";
    case "delete":
      return "nothing to delete yet: send a message first";
    case "rewind":
      return "nothing to rewind yet: send a message first";
    case "interrupt":
      return "nothing to interrupt yet: send a message first";
    default:
      return name ? `${name} needs a session: send a message first` : "needs a session: send a message first";
  }
}

export function noKeyHint(id: string, keyEnv?: string): string {
  const where = `providers.${id}.apiKey`;
  return keyEnv
    ? `no key for ${id}: set ${keyEnv} or add ${where} to ~/.koichi/config.json`
    : `no key for ${id}: add ${where} to ~/.koichi/config.json`;
}

export async function countFolderSessions(client: DaemonClient, projectRoot: string): Promise<number | null> {
  try {
    const res = await client.request<{ sessions: { projectRoot: string }[] }>("sessions.list", { limit: 1000 });
    return res.sessions.filter((s) => samePath(s.projectRoot, projectRoot)).length;
  } catch {
    return null;
  }
}

function isSessionEffort(value: string | undefined): value is "low" | "medium" | "high" | "xhigh" {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

export interface FirstMessageRuntime {
  client: DaemonClient;
  store: TuiStore;
  text: string;
  projectRoot: string;
  title?: string;
  note(text: string): void;
  fail(what: string, e: unknown): void;
  paint(): void;
  setComposer(text: string): void;
  clearComposer(): void;
  trackNew(sessionId: string): void;
  markUsed(sessionId: string): void;
  attached(sessionId: string): Promise<void>;
  openModelPicker(): void;
}

export type FirstMessageOutcome = "need-model" | "noted" | "sent";

export async function sendFirstMessage(rt: FirstMessageRuntime): Promise<FirstMessageOutcome> {
  const text = rt.text.trim();
  if (text.length === 0) {
    rt.clearComposer();
    rt.paint();
    return "noted";
  }
  if (rt.store.getSnapshot().turnState !== "idle") {
    rt.setComposer(rt.text);
    rt.paint();
    return "noted";
  }
  if (text.startsWith("/")) {
    rt.clearComposer();
    rt.note(draftNoteFor(text));
    rt.paint();
    return "noted";
  }
  const snap = rt.store.getSnapshot();
  if (snap.model === undefined) {
    rt.setComposer(rt.text);
    rt.note("pick a model first");
    rt.openModelPicker();
    rt.paint();
    return "need-model";
  }
  rt.clearComposer();
  rt.store.addPending(text);
  rt.paint();
  let id: string;
  try {
    const created = await createSession(rt.client, {
      projectRoot: rt.projectRoot,
      ...(rt.title ? { title: rt.title } : {}),
      mode: snap.mode === "plan" || snap.mode === "auto" || snap.mode === "build" ? snap.mode : "build",
      model: snap.model,
      ...(isSessionEffort(snap.effort) ? { effort: snap.effort } : {}),
    });
    id = created.session.sessionId;
    rt.trackNew(id);
    rt.markUsed(id);
    await rt.attached(id);
    rt.store.addPending(text);
  } catch (e) {
    rt.store.clearPending();
    rt.setComposer(text);
    rt.fail("prompt", e);
    return "noted";
  }
  try {
    await prompt(rt.client, { sessionId: id, text });
  } catch (e) {
    rt.store.clearPending();
    rt.setComposer(text);
    rt.fail("prompt", e);
  }
  return "sent";
}

export interface DraftControllerDeps {
  client: DaemonClient;
  store: TuiStore;
  title?: string;
  getSid(): string | null;
  setSid(sid: string | null): void;
  resetForSession(): void;
  focusComposer(): void;
  setComposer(text: string): void;
  clearComposer(): void;
  refresh(): Promise<{ projectRoot?: string } | null>;
  report(what: string, e: unknown): void;
  note(text: string): void;
  paint(): void;
  trackNew(sessionId: string): void;
  markUsed(sessionId: string): void;
  openModelPicker(title?: string): Promise<void>;
  welcomeCount(count: number | null): void;
}

export interface DraftController {
  switchTo(next: string): Promise<void>;
  goDraft(projectRoot?: string): Promise<string>;
  submitDraft(expanded: string): void;
  start(): void;
}

export function createDraftController(deps: DraftControllerDeps): DraftController {
  const reloadWelcome = (): void => {
    if (deps.getSid() !== null) return;
    const root = deps.store.getSnapshot().projectRoot ?? process.cwd();
    void countFolderSessions(deps.client, root).then((n) => {
      if (deps.getSid() !== null || (deps.store.getSnapshot().projectRoot ?? process.cwd()) !== root) return;
      deps.welcomeCount(n);
      deps.paint();
    });
  };

  const switchTo = async (next: string): Promise<void> => {
    if (next === deps.getSid()) {
      deps.focusComposer();
      return;
    }
    const prev = deps.getSid();
    if (prev !== null) {
      try {
        await deps.client.request("sessions.unsubscribe", { sessionId: prev });
      } catch {}
    }
    deps.setSid(next);
    deps.store.resetSession(next);
    deps.resetForSession();
    await deps.refresh();
    try {
      await deps.client.request("sessions.subscribe", { sessionId: next });
    } catch (e) {
      deps.report("switch", e);
    }
    deps.focusComposer();
    deps.paint();
  };

  const goDraft = async (projectRoot?: string): Promise<string> => {
    const prev = deps.getSid();
    if (prev !== null) {
      try {
        await deps.client.request("sessions.unsubscribe", { sessionId: prev });
      } catch {}
    }
    const root = projectRoot ?? deps.store.getSnapshot().projectRoot ?? (await deps.refresh())?.projectRoot ?? process.cwd();
    deps.setSid(null);
    deps.store.resetDraft(root);
    deps.resetForSession();
    deps.welcomeCount(null);
    reloadWelcome();
    deps.focusComposer();
    deps.paint();
    return root;
  };

  const submitDraft = (expanded: string): void => {
    void sendFirstMessage({
      client: deps.client,
      store: deps.store,
      text: expanded,
      projectRoot: deps.store.getSnapshot().projectRoot ?? process.cwd(),
      title: deps.title,
      note: deps.note,
      fail: deps.report,
      paint: deps.paint,
      setComposer: deps.setComposer,
      clearComposer: deps.clearComposer,
      trackNew: deps.trackNew,
      markUsed: deps.markUsed,
      attached: (id) => switchTo(id),
      openModelPicker: () => void deps.openModelPicker().catch((e) => deps.report("model", e)),
    });
  };

  const start = (): void => {
    reloadWelcome();
    if (deps.getSid() === null && deps.store.getSnapshot().model === undefined) {
      void deps.openModelPicker(WELCOME_MODEL_TITLE).catch((e) => deps.report("model", e));
    }
  };

  return { switchTo, goDraft, submitDraft, start };
}
