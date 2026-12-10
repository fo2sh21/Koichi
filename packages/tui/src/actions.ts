import type { DaemonClient } from "../../../src/client/types.ts";
import { draftNoteFor, noKeyHint } from "./draft.ts";
import type { TuiPrefs } from "./prefs.ts";
import type { TuiStore } from "./store.ts";
import type { ListItem, ListPicker } from "./listpicker.ts";
import { LedgerFlow } from "./ledger-flow.ts";
import { RewindFlow } from "./rewind-flow.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export const MODES = ["plan", "build", "smart", "auto"] as const;

export interface SessionInfo {
  sessionId: string;
  title?: string;
  projectRoot: string;
  mode: string;
  model?: string;
  effort?: string;
  costUsd?: number;
}

interface ProviderModels {
  id: string;
  configured: boolean;
  defaultModel?: string;
  keyEnv?: string;
  models: string[];
}

export interface ActionHost {
  client: DaemonClient;
  store: TuiStore;
  list: ListPicker;
  sid(): string | null;
  isDraft(): boolean;
  goDraft(projectRoot?: string): Promise<string>;
  openList(): void;
  switchTo(sessionId: string): Promise<void>;
  created(sessionId: string): void;
  note(text: string): void;
  fail(what: string, e: unknown): void;
  paint(): void;
  remember?: (p: Partial<TuiPrefs>) => void;
  setComposer?: (text: string) => void;
}

export class Actions {
  private h: ActionHost;
  private rewinds: RewindFlow;
  private ledger: LedgerFlow;

  constructor(h: ActionHost) {
    this.h = h;
    this.rewinds = new RewindFlow(h);
    this.ledger = new LedgerFlow(h);
  }

  async refresh(): Promise<SessionInfo | null> {
    if (this.h.isDraft()) {
      const snap = this.h.store.getSnapshot();
      return { sessionId: "", projectRoot: snap.projectRoot ?? process.cwd(), mode: snap.mode ?? "build" };
    }
    try {
      const res = await this.h.client.request<{ session: SessionInfo }>("sessions.get", { sessionId: this.h.sid() });
      const s = res.session;
      this.h.store.setSession({ mode: s.mode, model: s.model, title: s.title, effort: s.effort, projectRoot: s.projectRoot, costUsd: s.costUsd });
      return s;
    } catch {
      return null;
    }
  }

  async run(name: string, arg: string): Promise<void> {
    try {
      if (name === "/new") await this.newSession();
      else if (name === "/model") await (arg ? this.setModel(arg) : this.pickModel());
      else if (name === "/effort") await (arg ? this.setEffort(arg) : this.pickEffort());
      else if (name === "/mode") await (arg ? this.setMode(arg) : this.pickMode());
      else if (name === "/rename") await this.rename(arg);
      else if (name === "/folder") await this.folder(arg);
      else if (name === "/rewind" || name === "/fork") await this.rewinds.pick(name === "/rewind" ? "rewind" : "fork");
      else if (name === "/rules") await this.ledger.open();
    } catch (e) {
      this.h.fail(name.slice(1), e);
    }
  }

  async newSession(projectRoot?: string): Promise<void> {
    const root = await this.h.goDraft(projectRoot);
    this.h.note(`new session in ${root}`);
  }

  async pickModel(title?: string): Promise<void> {
    this.h.list.begin("model");
    this.h.openList();
    this.h.paint();
    let providers: ProviderModels[];
    try {
      const snap = this.h.store.getSnapshot();
      const res = await this.h.client.request<{ providers: ProviderModels[] }>("models.list", snap.projectRoot ? { projectRoot: snap.projectRoot } : {});
      providers = res.providers;
    } catch (e) {
      this.h.list.fail(`models failed: ${e instanceof Error ? e.message : String(e)}`);
      this.h.paint();
      return;
    }
    this.showModelPicker(title ?? `model · now ${this.h.store.getSnapshot().model ?? "default"}`, providers);
  }

  private showModelPicker(title: string, providers: ProviderModels[]): void {
    const current = this.h.store.getSnapshot().model;
    const items: ListItem[] = [];
    for (const p of providers) {
      for (const m of p.models) {
        const value = `${p.id}/${m}`;
        items.push({
          value,
          label: m,
          group: p.id,
          ...(p.configured ? {} : { detail: "no key" }),
          ...(m === p.defaultModel ? { detail: p.configured ? "default" : "no key" } : {}),
          ...(value === current ? { current: true } : {}),
        });
      }
    }
    if (current !== undefined && !items.some((i) => i.value === current)) items.unshift({ value: current, label: current, current: true });
    this.h.list.show({
      title,
      items,
      allowCustom: true,
      hint: "type to filter, or provider/model · enter switch · esc close",
      onPick: (value) => {
        const prov = providers.find((p) => p.id === value.split("/")[0]);
        if (prov !== undefined && !prov.configured) {
          this.h.note(noKeyHint(prov.id, prov.keyEnv));
          this.showModelPicker(title, providers);
          this.h.openList();
          this.h.paint();
          return;
        }
        void this.setModel(value).catch((e) => this.h.fail("model", e));
      },
    });
    this.h.paint();
  }

  async setModel(spec: string): Promise<void> {
    if (this.h.isDraft()) {
      this.h.store.setSession({ model: spec });
      this.h.note(`model: ${spec}`);
      this.h.remember?.({ model: spec });
      return;
    }
    const snap = this.h.store.getSnapshot();
    const res = await this.h.client.request<{ model: string; effort?: string }>("sessions.setModel", {
      sessionId: this.h.sid(),
      model: spec,
      ...(isEffort(snap.effort) ? { effort: snap.effort } : {}),
    });
    this.h.store.setSession({ model: res.model, ...(res.effort ? { effort: res.effort } : {}) });
    this.h.note(`model: ${res.model} (from the next turn)`);
    this.h.remember?.({ model: res.model, ...(res.effort !== undefined ? { effort: res.effort as TuiPrefs["effort"] } : {}) });
  }

  async pickEffort(): Promise<void> {
    const cur = this.h.store.getSnapshot().effort;
    this.h.list.show({
      title: "reasoning effort",
      items: EFFORTS.map((e) => ({ value: e, label: e, ...(e === cur ? { current: true } : {}) })),
      onPick: (value) => void this.setEffort(value).catch((e) => this.h.fail("effort", e)),
    });
    this.h.openList();
    this.h.paint();
  }

  async setEffort(level: string): Promise<void> {
    if (!isEffort(level)) throw new Error(`effort must be one of ${EFFORTS.join(", ")}`);
    if (this.h.isDraft()) {
      this.h.store.setSession({ effort: level });
      this.h.note(`effort: ${level}`);
      this.h.remember?.({ effort: level });
      return;
    }
    const model = this.h.store.getSnapshot().model ?? (await this.defaultModel());
    if (model === undefined) throw new Error("no model to apply effort to; pick one with /model");
    const res = await this.h.client.request<{ model: string; effort?: string }>("sessions.setModel", { sessionId: this.h.sid(), model, effort: level });
    this.h.store.setSession({ model: res.model, effort: res.effort ?? level });
    this.h.note(`effort: ${level} (from the next turn)`);
    this.h.remember?.({ effort: (res.effort ?? level) as TuiPrefs["effort"] });
  }

  async pickMode(): Promise<void> {
    const cur = this.h.store.getSnapshot().mode;
    const detail: Record<string, string> = { plan: "read and plan, no edits", build: "edits the project; outside paths and risky commands ask", smart: "a reviewer decides risky calls; the rest as build", auto: "approves tools automatically within kernel policy" };
    this.h.list.show({
      title: "mode",
      items: MODES.map((m) => ({ value: m, label: m, detail: detail[m]!, ...(m === cur ? { current: true } : {}) })),
      onPick: (value) => void this.setMode(value).catch((e) => this.h.fail("mode", e)),
    });
    this.h.openList();
    this.h.paint();
  }

  async setMode(mode: string): Promise<void> {
    if (!(MODES as readonly string[]).includes(mode)) throw new Error(`mode must be one of ${MODES.join(", ")}`);
    if (this.h.isDraft()) {
      this.h.store.setSession({ mode });
      this.h.note(`mode: ${mode}`);
      return;
    }
    const res = await this.h.client.request<{ mode: string }>("sessions.setMode", {
      sessionId: this.h.sid(),
      mode,
      ...(mode === "auto" ? { confirm: true } : {}),
    });
    this.h.store.setSession({ mode: res.mode });
    this.h.note(`mode: ${res.mode}`);
  }

  async toggleMode(): Promise<void> {
    const cur = this.h.store.getSnapshot().mode;
    await this.setMode(cur === "plan" ? "build" : "plan");
  }

  async rename(title: string): Promise<void> {
    const name = title.trim();
    if (name.length === 0) throw new Error("usage: /rename <title>");
    if (this.h.isDraft()) {
      this.h.note(draftNoteFor("/rename"));
      return;
    }
    await this.h.client.request("sessions.rename", { sessionId: this.h.sid(), title: name });
    this.h.store.setSession({ title: name });
    this.h.note(`renamed to ${name}`);
  }

  async folder(path: string): Promise<void> {
    const raw = path.trim().replace(/^"(.*)"$/, "$1");
    if (raw.length === 0) throw new Error("usage: /folder <path>");
    const base = this.h.store.getSnapshot().projectRoot ?? (await this.refresh())?.projectRoot ?? process.cwd();
    const target = /^([A-Za-z]:)?[\\/]/.test(raw) ? raw : `${base.replace(/[\\/]+$/, "")}/${raw}`;
    await this.newSession(target);
  }

  private async defaultModel(): Promise<string | undefined> {
    const res = await this.h.client.request<{ providers: ProviderModels[]; defaultProvider?: string }>("models.list", {});
    const p = res.providers.find((x) => x.id === res.defaultProvider) ?? res.providers.find((x) => x.configured);
    return p?.defaultModel ? `${p.id}/${p.defaultModel}` : undefined;
  }
}

function isEffort(v: string | undefined): v is (typeof EFFORTS)[number] {
  return v !== undefined && (EFFORTS as readonly string[]).includes(v);
}
