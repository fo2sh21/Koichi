import { fuzzyRank } from "./fuzzy.ts";

export interface PaletteCommand {
  name: string;
  description: string;
  takesArgs: boolean;
  local: boolean;
}

export const LOCAL_COMMANDS: PaletteCommand[] = [
  { name: "/help", description: "Show key hints and commands", takesArgs: false, local: true },
  { name: "/new", description: "Start a new session in this folder (ctrl+n)", takesArgs: false, local: true },
  { name: "/sessions", description: "Switch, rename, archive or delete sessions (ctrl+s)", takesArgs: false, local: true },
  { name: "/model", description: "Pick the provider and model (ctrl+p), or /model provider/model", takesArgs: false, local: true },
  { name: "/effort", description: "Set reasoning effort: low, medium, high, xhigh", takesArgs: false, local: true },
  { name: "/mode", description: "Switch mode: plan, build or auto (shift+tab toggles plan/build)", takesArgs: false, local: true },
  { name: "/rename", description: "Rename this session: /rename <title>", takesArgs: true, local: true },
  { name: "/folder", description: "Start a session in another folder: /folder <path>", takesArgs: true, local: true },
  { name: "/diff", description: "Show the working-tree diff", takesArgs: false, local: true },
  { name: "/fork", description: "Fork this session from a checkpoint into a new session", takesArgs: false, local: true },
  { name: "/quit", description: "Exit the TUI", takesArgs: false, local: true },
];

export function toPaletteCommands(daemon: Array<{ name: string; description: string; args?: unknown }>): PaletteCommand[] {
  return daemon.map((c) => ({
    name: c.name.startsWith("/") ? c.name : `/${c.name}`,
    description: c.description,
    takesArgs: c.args !== undefined,
    local: false,
  }));
}

export class SlashPalette {
  open = false;
  query = "";
  highlighted = 0;
  daemon: PaletteCommand[] = [];
  loaded = false;
  loadFailed = false;
  version = 0;
  private loading: Promise<void> | null = null;

  filtered(): PaletteCommand[] {
    const all = [...this.daemon, ...LOCAL_COMMANDS];
    if (this.query.length === 0) {
      return [...all].sort((a, b) => (a.name < b.name ? -1 : 1));
    }
    const stripped = this.query.startsWith("/") ? this.query.slice(1) : this.query;
    return fuzzyRank(
      stripped,
      all.map((c) => ({ name: c.name.startsWith("/") ? c.name.slice(1) : c.name, cmd: c })),
    ).map((r) => (r as { cmd: PaletteCommand }).cmd);
  }

  current(): PaletteCommand | null {
    const list = this.filtered();
    if (list.length === 0) return null;
    return list[Math.min(this.highlighted, list.length - 1)] ?? null;
  }

  setQuery(query: string): void {
    this.query = query;
    this.highlighted = 0;
  }

  move(delta: number): void {
    const n = this.filtered().length;
    if (n === 0) return;
    this.highlighted = (this.highlighted + delta + n) % n;
  }

  ensureLoaded(load: () => Promise<PaletteCommand[]>): Promise<void> {
    if (this.loaded || this.loading !== null) return this.loading ?? Promise.resolve();
    this.loading = (async () => {
      try {
        this.daemon = await load();
        this.loaded = true;
        this.loadFailed = false;
      } catch {
        this.loadFailed = true;
      } finally {
        this.loading = null;
        this.version++;
      }
    })();
    return this.loading;
  }

  retry(load: () => Promise<PaletteCommand[]>): Promise<void> {
    this.loaded = false;
    this.loadFailed = false;
    return this.ensureLoaded(load);
  }
}
